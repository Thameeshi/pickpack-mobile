/**
 * TaskService — Task Operations & Verification Logic
 * 
 * Provides functions for querying, modifying, and handling tasks in Firestore:
 * 1. QR Code Generation: Generates unique QR verification codes (`PPCK-XXXX-TIME`) for secure parcel scanning.
 * 2. Automated Invoicing: Compiles trip invoice calculations based on vehicle count, base fees, and priority weight.
 * 3. Driver Actions: Handles state changes (`acceptTask`, `rejectTask`, `arriveAtPickup`, `startProgress`, `completeTask`).
 * 4. Offline Integration: Wraps operations in offline-ready functions (e.g. `offlineAcceptTask`) which update the local cache
 *    and queue transactions when disconnected.
 */

import {
  collection, addDoc, getDoc, getDocs, updateDoc, setDoc, deleteDoc,
  doc, query, where,
} from 'firebase/firestore';
import { InvoiceRecord, Task, TaskCreatePayload, TaskStatus } from '../types';
import { notifyTaskAssigned } from './notificationService';
import { isDriverOnTrip } from './tripService';
import { uploadFileToStorage } from './storageUpload';
import { db } from './firebase';

const APPROVAL_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes
const DEFAULT_BASE_FEE = 1000;
const DEFAULT_TAX_RATE = 0;

// ─── Generate unique QR code for a task ────────────────────────────
/**
 * Uniquely hashes a task ID and timestamp to create a driver-scannable code.
 * Structure: PPCK - [8-char slice of Firestore ID] - [Base36 timestamp]
 */
function generateQRCode(taskId: string): string {
  const short = taskId.slice(0, 8).toUpperCase();
  const ts = Date.now().toString(36).toUpperCase();
  return `PPCK-${short}-${ts}`;
}

/**
 * Calculates delivery costs dynamically based on task attributes:
 * - Priority scale: HIGH (1.5x), MEDIUM (1.2x), LOW/none (1.0x).
 * - Per-item surcharge: Additional 100 currency units per parcel.
 * Returns a complete draft invoice object linked to the task, trip, and driver.
 */
function buildTaskInvoice(task: Task, driverId: string, driverName: string, supervisorId: string, supervisorName?: string): Omit<InvoiceRecord, 'id'> {
  const priorityMultiplier = task.priority === 'HIGH' ? 1.5 : task.priority === 'MEDIUM' ? 1.2 : 1;
  const quantity = 1;
  // Cost = (Base Fee * Priority Multiplier) + (Item Count * 100 Surcharge)
  const unitPrice = Math.round(DEFAULT_BASE_FEE * priorityMultiplier + (task.itemCount || 0) * 100);
  const amount = quantity * unitPrice;
  const subtotal = amount;
  const taxAmount = Math.round(subtotal * DEFAULT_TAX_RATE);
  const total = subtotal + taxAmount;

  return {
    taskId: task.id || '',
    tripId: task.tripId,
    driverId,
    driverName,
    supervisorId,
    supervisorName: supervisorName || task.supervisorName || '',
    recipientName: task.recipientName,
    recipientPhone: task.recipientPhone,
    routeLabel: `${task.pickupLocation} → ${task.deliveryLocation}`,
    items: [
      {
        description: `Delivery fee for ${task.recipientName}`,
        quantity,
        unitPrice,
        amount,
      },
    ],
    subtotal,
    taxRate: DEFAULT_TAX_RATE,
    taxAmount,
    total,
    status: 'draft',
    dueAt: Date.now() + (7 * 24 * 60 * 60 * 1000), // Due in 7 days
    generatedBy: supervisorId,
    generatedByRole: 'supervisor',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

/**
 * Upserts a draft invoice document for a task to Firestore:
 * - If an invoice already exists for the task ID, updates it with recalculated totals.
 * - Otherwise, writes a new document using the task ID as the invoice ID.
 * - Links the generated invoice reference back to the task document.
 */
async function createInvoiceForTask(task: Task, driverId: string, driverName: string, supervisorId: string, supervisorName?: string): Promise<string | null> {
  if (!task.id) return null;

  const invoiceRef = doc(db, 'invoices', task.id);
  const invoice = buildTaskInvoice(task, driverId, driverName, supervisorId, supervisorName);
  const invoiceSnap = await getDoc(invoiceRef);
  
  if (invoiceSnap.exists()) {
    // Modify existing invoice sheet
    await updateDoc(invoiceRef, { ...invoice, updatedAt: Date.now() });
    await updateDoc(doc(db, 'tasks', task.id), { invoiceId: invoiceRef.id, updatedAt: Date.now() });
    return invoiceRef.id;
  }

  // Create new invoice record in the db
  await setDoc(invoiceRef, invoice);
  await updateDoc(doc(db, 'tasks', task.id), { invoiceId: invoiceRef.id, updatedAt: Date.now() });
  return invoiceRef.id;
}

// ─── Create a new task ─────────────────────────────────────────────
/**
 * Persists a new delivery task document into the Firestore database:
 * 1. Checks if a driver is assigned; if yes, sets status to 'assigned', otherwise 'pending'.
 * 2. Establishes a 30-minute response gate for drivers to accept or decline the assignment.
 * 3. Writes task to firestore, receives a doc ID, then updates the document with a generated QR code.
 * 4. Triggers automatic invoice drafting and links task to the driver's active trip if they are currently on shift.
 * 5. Sends a push notification to notify the driver of their assignment.
 */
export async function createTask(payload: TaskCreatePayload): Promise<string> {
  const now = Date.now();
  const taskData: Omit<Task, 'id'> = {
    ...payload,
    status: payload.assignedDriverId ? 'assigned' : 'pending',
    priority: payload.priority || 'MEDIUM',
    qrCode: '', // Will be set after we get the doc ID
    driverAccepted: false,
    assignedAt: payload.assignedDriverId ? now : undefined,
    approvalDeadline: payload.assignedDriverId ? now + APPROVAL_TIMEOUT_MS : undefined,
    offlineSynced: true,
    createdAt: now,
    updatedAt: now,
  };

  // Add initial document shell to get an ID
  const docRef = await addDoc(collection(db, 'tasks'), taskData);

  // Now set the QR code with the real doc ID
  const qrCode = generateQRCode(docRef.id);
  await updateDoc(doc(db, 'tasks', docRef.id), { qrCode });

  // Generate the invoice drafting pipeline
  if (payload.assignedDriverId) {
    try {
      const taskWithId: Task = { ...taskData, id: docRef.id } as Task;
      await createInvoiceForTask(taskWithId, payload.assignedDriverId, payload.assignedDriverName || '', payload.supervisorId, payload.supervisorName);
    } catch (error) {
      console.log('Failed to create invoice for task:', error);
    }
  }

  // Send notification to assigned driver
  if (payload.assignedDriverId) {
    try {
      // Auto-link to active trip if driver is currently on one
      const { getActiveTrip, addTaskToTrip } = require('./tripService');
      const activeTrip = await getActiveTrip(payload.assignedDriverId);
      if (activeTrip?.id) {
        await updateDoc(doc(db, 'tasks', docRef.id), { tripId: activeTrip.id });
        await addTaskToTrip(activeTrip.id, docRef.id);
      }
    } catch (e) {
      console.log('Failed to link new task to active trip:', e);
    }

    try {
      await notifyTaskAssigned(
        payload.assignedDriverId,
        docRef.id,
        `${payload.pickupLocation} → ${payload.deliveryLocation}`,
        payload.supervisorId,
        payload.supervisorName || 'Supervisor',
      );
    } catch (e) {
      console.log('Failed to send notification:', e);
    }
  }

  return docRef.id;
}

// ─── Get task by ID ────────────────────────────────────────────────
export async function getTaskById(taskId: string): Promise<Task | null> {
  const snap = await getDoc(doc(db, 'tasks', taskId));
  return snap.exists() ? { id: snap.id, ...snap.data() } as Task : null;
}

// ─── Get ALL tasks (no composite index needed) ────────────────────
export async function getAllTasks(): Promise<Task[]> {
  try {
    const snap = await getDocs(collection(db, 'tasks'));
    const tasks = snap.docs.map(d => ({ id: d.id, ...d.data() } as Task));
    return tasks.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  } catch (e) {
    console.log('getAllTasks error:', e);
    return [];
  }
}

// ─── Get tasks by supervisor ───────────────────────────────────────
export async function getTasksBySupervisor(supervisorId: string): Promise<Task[]> {
  if (!supervisorId) return [];
  const q = query(collection(db, 'tasks'), where('supervisorId', '==', supervisorId));
  const snap = await getDocs(q);
  const tasks = snap.docs.map(d => ({ id: d.id, ...d.data() } as Task));
  return tasks.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

// ─── Get tasks by driver ──────────────────────────────────────────
export async function getTasksByDriver(driverId: string): Promise<Task[]> {
  if (!driverId) return [];
  const q = query(collection(db, 'tasks'), where('assignedDriverId', '==', driverId));
  const snap = await getDocs(q);
  const tasks = snap.docs.map(d => ({ id: d.id, ...d.data() } as Task));
  return tasks.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

// ─── Update task ──────────────────────────────────────────────────
export async function updateTask(taskId: string, updates: Partial<Task>): Promise<void> {
  await updateDoc(doc(db, 'tasks', taskId), { ...updates, updatedAt: Date.now() });
}

// ─── Assign task to driver (with notification) ────────────────────
export async function assignTaskToDriver(
  taskId: string,
  driverId: string,
  driverName?: string,
  supervisorId?: string,
  supervisorName?: string,
): Promise<void> {
  const now = Date.now();
  const task = await getTaskById(taskId);
  
  const updates: Partial<Task> = {
    assignedDriverId: driverId,
    assignedDriverName: driverName || '',
    status: 'assigned' as TaskStatus,
    driverAccepted: false,
    assignedAt: now,
    approvalDeadline: now + APPROVAL_TIMEOUT_MS,
    updatedAt: now,
  };

  try {
    const { getActiveTrip, addTaskToTrip } = require('./tripService');
    const activeTrip = await getActiveTrip(driverId);
    if (activeTrip?.id) {
      updates.tripId = activeTrip.id;
      await addTaskToTrip(activeTrip.id, taskId);
    }
  } catch (e) {
    console.log('Failed to auto-link task to trip:', e);
  }

  await updateDoc(doc(db, 'tasks', taskId), updates);

  try {
    if (task) {
      await createInvoiceForTask(
        task,
        driverId,
        driverName || task.assignedDriverName || '',
        supervisorId || task.supervisorId || '',
        supervisorName || task.supervisorName,
      );
    }
  } catch (error) {
    console.log('Failed to create invoice during assignment:', error);
  }

  // Send notification
  try {
    await notifyTaskAssigned(
      driverId,
      taskId,
      task ? `${task.pickupLocation} → ${task.deliveryLocation}` : 'New delivery',
      supervisorId || '',
      supervisorName || 'Supervisor',
    );
  } catch {}
}

// ─── Driver accepts a task ────────────────────────────────────────
export async function acceptTask(taskId: string): Promise<void> {
  await updateDoc(doc(db, 'tasks', taskId), {
    status: 'accepted' as TaskStatus,
    driverAccepted: true,
    acceptedAt: Date.now(),
    updatedAt: Date.now(),
  });
}

// ─── Driver rejects a task ────────────────────────────────────────
export async function rejectTask(taskId: string, reason?: string): Promise<void> {
  await updateDoc(doc(db, 'tasks', taskId), {
    status: 'pending' as TaskStatus,
    assignedDriverId: null,
    assignedDriverName: null,
    driverAccepted: false,
    rejectedReason: reason || '',
    updatedAt: Date.now(),
  });
}

// ─── Update task status ───────────────────────────────────────────
export async function updateTaskStatus(
  taskId: string, status: TaskStatus, extras?: Partial<Task>
): Promise<void> {
  const updates: Partial<Task> = { status, updatedAt: Date.now(), ...extras };
  if (status === 'arrived') updates.arrivedAt = Date.now();
  if (status === 'delivered') updates.completedAt = Date.now();
  
  // Auto-link task to active trip when starting delivery
  if (status === 'in_progress') {
    const task = await getTaskById(taskId);
    if (task?.assignedDriverId && !task.tripId) {
      try {
        // Import dynamically to avoid circular deps
        const { getActiveTrip, addTaskToTrip } = require('./tripService');
        const activeTrip = await getActiveTrip(task.assignedDriverId);
        if (activeTrip?.id) {
          updates.tripId = activeTrip.id;
          await addTaskToTrip(activeTrip.id, taskId);
        }
      } catch (e) {
        console.log('Auto-link task to trip failed:', e);
      }
    }
  }
  
  await updateDoc(doc(db, 'tasks', taskId), updates);
}

// ─── Upload proof of delivery ─────────────────────────────────────
export async function uploadProofOfDelivery(
  taskId: string, imageUri: string, fileName: string
): Promise<string> {
  return uploadFileToStorage(
    imageUri,
    `proofOfDelivery/${taskId}/${fileName}`,
    'image/jpeg',
  );
}

// ─── Upload signature ─────────────────────────────────────────────
export async function uploadSignature(
  taskId: string, signatureUri: string,
): Promise<string> {
  return uploadFileToStorage(
    signatureUri,
    `signatures/${taskId}/${Date.now()}.png`,
    'image/png',
  );
}

// ─── Upload delivery document ─────────────────────────────────────
export async function uploadDeliveryDocument(
  taskId: string, imageUri: string,
): Promise<string> {
  return uploadFileToStorage(
    imageUri,
    `documents/${taskId}/${Date.now()}.jpg`,
    'image/jpeg',
  );
}

// ─── Complete task with full POD ──────────────────────────────────
export async function completeTask(
  taskId: string,
  proofUrl: string,
  lat: number,
  lng: number,
  signatureUrl?: string,
  documentUrl?: string,
  recipientConfirmedName?: string,
  odometerReading?: number,
): Promise<void> {
  await updateDoc(doc(db, 'tasks', taskId), {
    status: 'delivered' as TaskStatus,
    proofOfDeliveryUrl: proofUrl,
    signatureUrl: signatureUrl || null,
    deliveryDocumentUrl: documentUrl || null,
    recipientConfirmedName: recipientConfirmedName || null,
    deliveryLatitude: lat,
    deliveryLongitude: lng,
    odometerAtDelivery: odometerReading || null,
    completedAt: Date.now(),
    updatedAt: Date.now(),
  });
}

// ─── Delete task ──────────────────────────────────────────────────
export async function deleteTask(taskId: string): Promise<void> {
  await deleteDoc(doc(db, 'tasks', taskId));
}

// ─── Verify QR code scan ─────────────────────────────────────────
export async function verifyQRScan(taskId: string, scannedCode: string): Promise<boolean> {
  const task = await getTaskById(taskId);
  if (!task || task.qrCode !== scannedCode) return false;
  await updateDoc(doc(db, 'tasks', taskId), {
    status: 'arrived' as TaskStatus,
    arrivedAt: Date.now(),
    scannedAt: Date.now(),
    updatedAt: Date.now(),
  });
  return true;
}

// ═══════════════════════════════════════════════════════════════════
// OFFLINE-AWARE WRAPPERS
// These check connectivity and either execute directly or queue.
// ═══════════════════════════════════════════════════════════════════
import NetInfo from '@react-native-community/netinfo';
import {
  addToQueue,
  updateCachedTask,
  getCachedTasks,
} from './offlineService';

/** Check if the device currently has internet */
async function checkOnline(): Promise<boolean> {
  try {
    const state = await NetInfo.fetch();
    return !!(state.isConnected && state.isInternetReachable !== false);
  } catch {
    return false;
  }
}

/**
 * Offline-aware accept task.
 * Returns `{ offline: true }` if action was queued, `{ offline: false }` if executed live.
 */
export async function offlineAcceptTask(taskId: string): Promise<{ offline: boolean }> {
  const online = await checkOnline();
  if (online) {
    await acceptTask(taskId);
    return { offline: false };
  }

  // Queue the action
  await addToQueue('accept_task', taskId);
  // Optimistically update the cache
  await updateCachedTask(taskId, {
    status: 'accepted' as TaskStatus,
    driverAccepted: true,
    acceptedAt: Date.now(),
    offlineSynced: false,
  });
  return { offline: true };
}

/**
 * Offline-aware reject task.
 */
export async function offlineRejectTask(
  taskId: string,
  reason?: string,
): Promise<{ offline: boolean }> {
  const online = await checkOnline();
  if (online) {
    await rejectTask(taskId, reason);
    return { offline: false };
  }

  await addToQueue('reject_task', taskId, { reason: reason || '' });
  await updateCachedTask(taskId, {
    status: 'pending' as TaskStatus,
    assignedDriverId: undefined,
    assignedDriverName: undefined,
    driverAccepted: false,
    rejectedReason: reason || '',
    offlineSynced: false,
  });
  return { offline: true };
}

/**
 * Offline-aware update task status.
 */
export async function offlineUpdateTaskStatus(
  taskId: string,
  status: TaskStatus,
  extras?: Partial<Task>,
): Promise<{ offline: boolean }> {
  const online = await checkOnline();
  if (online) {
    await updateTaskStatus(taskId, status, extras);
    return { offline: false };
  }

  await addToQueue('update_status', taskId, { status, extras: extras || {} });
  const cacheUpdates: Partial<Task> = {
    status,
    offlineSynced: false,
    ...extras,
  };
  if (status === 'arrived') cacheUpdates.arrivedAt = Date.now();
  if (status === 'delivered') cacheUpdates.completedAt = Date.now();
  await updateCachedTask(taskId, cacheUpdates);
  return { offline: true };
}

/**
 * Offline-aware complete task (with proof of delivery).
 * When offline, local file URIs are stored in the queue and will be
 * uploaded by the sync engine when the connection returns.
 */
export async function offlineCompleteTask(
  taskId: string,
  proofUrl: string,
  lat: number,
  lng: number,
  signatureUrl?: string,
  documentUrl?: string,
  recipientConfirmedName?: string,
  odometerReading?: number,
): Promise<{ offline: boolean }> {
  const online = await checkOnline();
  if (online) {
    await completeTask(taskId, proofUrl, lat, lng, signatureUrl, documentUrl, recipientConfirmedName, odometerReading);
    return { offline: false };
  }

  await addToQueue('complete_task', taskId, {
    proofUrl,
    lat,
    lng,
    signatureUrl: signatureUrl || '',
    documentUrl: documentUrl || '',
    recipientConfirmedName: recipientConfirmedName || '',
    odometerReading: odometerReading || 0,
  });
  await updateCachedTask(taskId, {
    status: 'delivered' as TaskStatus,
    proofOfDeliveryUrl: proofUrl,
    signatureUrl: signatureUrl || undefined,
    deliveryDocumentUrl: documentUrl || undefined,
    recipientConfirmedName: recipientConfirmedName || undefined,
    deliveryLatitude: lat,
    deliveryLongitude: lng,
    completedAt: Date.now(),
    offlineSynced: false,
  });
  return { offline: true };
}

/**
 * Offline-aware get task by ID.
 * Returns task from Firestore if online, otherwise falls back to local cache.
 */
export async function offlineGetTaskById(taskId: string): Promise<Task | null> {
  const online = await checkOnline();
  if (online) {
    try {
      const task = await getTaskById(taskId);
      if (task) {
        // Cache this single task or update cache
        await updateCachedTask(taskId, task);
        return task;
      }
    } catch {}
  }
  
  // Fall back to cache
  const cached = await getCachedTasks();
  return cached.find(t => t.id === taskId) || null;
}
