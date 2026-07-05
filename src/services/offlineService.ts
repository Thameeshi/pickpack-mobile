/**
 * OfflineService — Core Offline Sync & Local Cache Engine (React Native)
 *
 * This file implements offline resiliency for the mobile driver app. It manages three key areas:
 * 1. Offline Queue: When internet connection is lost, actions (e.g. accepting/delivering packages)
 *    are serialized as JSON and stored in AsyncStorage (persistent local storage).
 * 2. Offline Task Cache: Saves copy of task documents locally, allowing the driver to query
 *    details and view their routes even without internet.
 * 3. Offline Sync Engine: Processes queue transactions in sequence once connection returns.
 * 
 * Data reconciliation uses 'Optimistic Updates' - updating local state immediately so that
 * the driver experiences a fast and seamless interface, while syncing data behind the scenes.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { OfflineQueueItem, OfflineActionType, Task, TaskStatus } from '../types';

// AsyncStorage Keys — standard identifier prefix keys
const QUEUE_KEY = '@pickpack_offline_queue';
const TASK_CACHE_KEY = '@pickpack_task_cache';
const LAST_SYNC_KEY = '@pickpack_last_sync';


// ═══════════════════════════════════════════════════════════════════
// 1. OFFLINE QUEUE — manages pending actions
// ═══════════════════════════════════════════════════════════════════

/** Add an action to the offline queue */
export async function addToQueue(
  action: OfflineActionType,
  taskId: string,
  payload: Record<string, unknown> = {},
): Promise<OfflineQueueItem> {
  const queue = await getQueue();
  const item: OfflineQueueItem = {
    id: `offline_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    action,
    taskId,
    payload,
    createdAt: Date.now(),
    synced: false,
    retryCount: 0,
    maxRetries: 5,
  };
  queue.push(item);
  await AsyncStorage.setItem(QUEUE_KEY, JSON.stringify(queue));
  return item;
}

/** Get all pending (unsynced) actions from the queue */
export async function getQueue(): Promise<OfflineQueueItem[]> {
  try {
    const raw = await AsyncStorage.getItem(QUEUE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as OfflineQueueItem[];
    return parsed.filter(item => !item.synced);
  } catch {
    return [];
  }
}

/** Remove a specific item from the queue (after successful sync) */
export async function removeFromQueue(id: string): Promise<void> {
  const queue = await getQueue();
  const filtered = queue.filter(item => item.id !== id);
  await AsyncStorage.setItem(QUEUE_KEY, JSON.stringify(filtered));
}

/** Mark an item as failed with an error message */
export async function markQueueItemFailed(id: string, error: string): Promise<void> {
  try {
    const raw = await AsyncStorage.getItem(QUEUE_KEY);
    if (!raw) return;
    const queue = JSON.parse(raw) as OfflineQueueItem[];
    const updated = queue.map(item =>
      item.id === id
        ? { ...item, retryCount: item.retryCount + 1, lastError: error }
        : item,
    );
    await AsyncStorage.setItem(QUEUE_KEY, JSON.stringify(updated));
  } catch {}
}

/** Clear the entire queue (use on logout) */
export async function clearQueue(): Promise<void> {
  await AsyncStorage.removeItem(QUEUE_KEY);
}

/** Get the count of pending items */
export async function getPendingCount(): Promise<number> {
  const queue = await getQueue();
  return queue.length;
}

// ═══════════════════════════════════════════════════════════════════
// 2. OFFLINE TASK CACHE — caches driver tasks locally
// ═══════════════════════════════════════════════════════════════════

/** Cache a list of tasks to local storage */
export async function cacheTasks(tasks: Task[]): Promise<void> {
  try {
    await AsyncStorage.setItem(TASK_CACHE_KEY, JSON.stringify(tasks));
  } catch (e) {
    console.log('cacheTasks error:', e);
  }
}

/** Get cached tasks from local storage */
export async function getCachedTasks(): Promise<Task[]> {
  try {
    const raw = await AsyncStorage.getItem(TASK_CACHE_KEY);
    if (!raw) return [];
    return JSON.parse(raw) as Task[];
  } catch {
    return [];
  }
}

/** Optimistically update a single cached task (when offline action is taken) */
export async function updateCachedTask(
  taskId: string,
  updates: Partial<Task>,
): Promise<void> {
  try {
    const tasks = await getCachedTasks();
    const updated = tasks.map(t =>
      t.id === taskId ? { ...t, ...updates, updatedAt: Date.now() } : t,
    );
    await AsyncStorage.setItem(TASK_CACHE_KEY, JSON.stringify(updated));
  } catch (e) {
    console.log('updateCachedTask error:', e);
  }
}

/** Clear the task cache (use on logout) */
export async function clearTaskCache(): Promise<void> {
  await AsyncStorage.removeItem(TASK_CACHE_KEY);
}

/** Get the last successful sync timestamp */
export async function getLastSyncTime(): Promise<number | null> {
  try {
    const raw = await AsyncStorage.getItem(LAST_SYNC_KEY);
    return raw ? parseInt(raw, 10) : null;
  } catch {
    return null;
  }
}

/** Set the last successful sync timestamp */
export async function setLastSyncTime(timestamp: number): Promise<void> {
  await AsyncStorage.setItem(LAST_SYNC_KEY, String(timestamp));
}

// ═══════════════════════════════════════════════════════════════════
// 3. OFFLINE SYNC ENGINE — processes the queue when online
// ═══════════════════════════════════════════════════════════════════

export interface SyncReport {
  total: number;
  synced: number;
  failed: number;
  errors: Array<{ id: string; action: string; error: string }>;
}

/**
 * Process the entire offline queue, executing each action sequentially against Firestore:
 * 1. Checks if the queue has pending actions; if empty, returns immediately.
 * 2. Iterates over queue items sequentially:
 *    - Re-fetches current queue state to handle dynamic changes or remapped IDs.
 *    - Skips actions that have exceeded their maximum retry limits.
 *    - Attempts execution via `executeSyncAction`.
 *    - On success: removes the item from the AsyncStorage queue.
 *    - On failure: increments the item's retry counter and logs the error.
 * 3. Updates the last sync timestamp in local storage if at least one item was synced.
 */
export async function processQueue(): Promise<SyncReport> {
  const queue = await getQueue();
  const report: SyncReport = {
    total: queue.length,
    synced: 0,
    failed: 0,
    errors: [],
  };

  if (queue.length === 0) return report;

  console.log(`🔄 Processing offline queue: ${queue.length} items`);

  for (const item of queue) {
    // Refresh queue reference: subsequent sync runs might modify or delete elements
    const currentQueue = await getQueue();
    const latestItem = currentQueue.find(q => q.id === item.id) || item;

    // Fail-safe limit: Avoid blocking the queue infinitely with a corrupted command
    if (latestItem.retryCount >= latestItem.maxRetries) {
      report.failed++;
      report.errors.push({
        id: latestItem.id,
        action: latestItem.action,
        error: `Max retries exceeded (${latestItem.maxRetries})`,
      });
      continue;
    }

    try {
      // Execute the Firestore query corresponding to the action type
      await executeSyncAction(latestItem);
      
      // Remove item from AsyncStorage queue on success
      await removeFromQueue(latestItem.id);
      report.synced++;
      console.log(`✅ Synced: ${latestItem.action} for task ${latestItem.taskId}`);
    } catch (e: any) {
      const errorMsg = e?.message || String(e);
      // Increment failure retryCount locally so it doesn't loop infinitely
      await markQueueItemFailed(latestItem.id, errorMsg);
      report.failed++;
      report.errors.push({
        id: latestItem.id,
        action: latestItem.action,
        error: errorMsg,
      });
      console.log(`❌ Sync failed: ${latestItem.action} for task ${latestItem.taskId}: ${errorMsg}`);
    }
  }

  // Update synchronization watermark timestamp
  if (report.synced > 0) {
    await setLastSyncTime(Date.now());
  }

  console.log(`🔄 Sync complete: ${report.synced}/${report.total} synced, ${report.failed} failed`);
  return report;
}

/** Execute a single offline action against Firestore */
async function executeSyncAction(item: OfflineQueueItem): Promise<void> {
  const { action, taskId, payload } = item;

  const {
    acceptTask,
    rejectTask,
    updateTaskStatus,
    completeTask,
    uploadProofOfDelivery,
    uploadSignature,
    uploadDeliveryDocument,
  } = require('./taskService');

  switch (action) {
    case 'accept_task':
      await acceptTask(taskId);
      break;

    case 'reject_task':
      await rejectTask(taskId, (payload.reason as string) || undefined);
      break;

    case 'update_status': {
      const status = payload.status as TaskStatus;
      const extras = (payload.extras as Partial<Task>) || undefined;
      await updateTaskStatus(taskId, status, extras);
      break;
    }

    case 'complete_task': {
      // If there are local file URIs, upload them first
      let proofUrl = payload.proofUrl as string;
      let signatureUrl = payload.signatureUrl as string | undefined;
      let documentUrl = payload.documentUrl as string | undefined;

      // Upload proof photo if it's a local URI
      if (proofUrl && (proofUrl.startsWith('file://') || proofUrl.startsWith('/'))) {
        try {
          proofUrl = await uploadProofOfDelivery(
            taskId,
            proofUrl,
            `${taskId}-${Date.now()}.jpg`,
          );
        } catch (e: any) {
          throw new Error(`Proof photo upload failed: ${e?.message}`);
        }
      }

      // Upload signature if it's a local URI
      if (signatureUrl && (signatureUrl.startsWith('file://') || signatureUrl.startsWith('/'))) {
        try {
          signatureUrl = await uploadSignature(taskId, signatureUrl);
        } catch (e: any) {
          throw new Error(`Signature upload failed: ${e?.message}`);
        }
      }

      // Upload document if it's a local URI
      if (documentUrl && (documentUrl.startsWith('file://') || documentUrl.startsWith('/'))) {
        try {
          documentUrl = await uploadDeliveryDocument(taskId, documentUrl);
        } catch {
          // Document is optional, don't fail the whole sync
          documentUrl = undefined;
        }
      }

      await completeTask(
        taskId,
        proofUrl,
        (payload.lat as number) || 0,
        (payload.lng as number) || 0,
        signatureUrl,
        documentUrl,
        (payload.recipientConfirmedName as string) || undefined,
        (payload.odometerReading as number) || undefined,
      );
      break;
    }

    case 'start_trip': {
      const { startTrip, linkAcceptedTasksToTrip } = require('./tripService');
      const { addOdometerReading, uploadOdometerPhoto } = require('./fuelService');

      const tempTripId = taskId; // taskId holds the tempTripId we generated
      const {
        driverId,
        driverName,
        startOdometer,
        startLocation,
        endLocation,
        middleLocations,
        photoUri,
        location,
      } = payload;

      // 1. Start the trip on Firestore
      const realTripId = await startTrip(
        driverId as string,
        driverName as string,
        startOdometer as number,
        startLocation as string,
        endLocation as string,
        middleLocations as string[],
      );

      // 2. Link accepted tasks
      try {
        await linkAcceptedTasksToTrip(driverId as string, realTripId);
      } catch (e) {
        console.log('Sync: failed to link tasks:', e);
      }

      // 3. Create start odometer reading
      try {
        const readingId = await addOdometerReading({
          driverId: driverId as string,
          driverName: driverName as string,
          reading: startOdometer as number,
          type: 'trip_start',
          location: (location as any) || undefined,
          tripId: realTripId,
          timestamp: Date.now(),
          verified: false,
        });

        if (photoUri && ((photoUri as string).startsWith('file://') || (photoUri as string).startsWith('/'))) {
          try {
            await uploadOdometerPhoto(readingId, photoUri as string);
          } catch (e) {
            console.log('Sync: failed to upload start odometer photo:', e);
          }
        }
      } catch (e) {
        console.log('Sync: failed to create start odometer reading:', e);
      }

      // 4. Check if an end_trip is also queued (trip was ended offline)
      //    If so, do NOT restore the trip to local cache — it's already cleared
      const currentQueueRaw = await AsyncStorage.getItem(QUEUE_KEY);
      const currentQueueItems = currentQueueRaw ? JSON.parse(currentQueueRaw) as OfflineQueueItem[] : [];
      const hasQueuedEndTrip = currentQueueItems.some(
        q => !q.synced && q.action === 'end_trip' && (q.taskId === tempTripId || q.taskId === realTripId)
      );

      if (!hasQueuedEndTrip) {
        // Only update local cache if the trip is still ongoing
        try {
          const rawActive = await AsyncStorage.getItem('@pickpack_active_trip');
          if (rawActive) {
            const activeTrip = JSON.parse(rawActive);
            if (activeTrip.id === tempTripId) {
              activeTrip.id = realTripId;
              await AsyncStorage.setItem('@pickpack_active_trip', JSON.stringify(activeTrip));
            }
          }
        } catch {}
      } else {
        console.log('Sync: end_trip is queued, NOT restoring trip to local cache');
      }

      // 5. CRITICAL: Remap any subsequent offline queue actions that refer to tempTripId!
      try {
        const rawQueue = await AsyncStorage.getItem(QUEUE_KEY);
        if (rawQueue) {
          const queue = JSON.parse(rawQueue) as OfflineQueueItem[];
          const mappedQueue = queue.map(qItem => {
            let updated = false;
            let newTaskId = qItem.taskId;
            let newPayload = { ...qItem.payload };

            if (qItem.taskId === tempTripId) {
              newTaskId = realTripId;
              updated = true;
            }

            if (qItem.payload && qItem.payload.tripId === tempTripId) {
              newPayload.tripId = realTripId;
              updated = true;
            }

            if (updated) {
              return { ...qItem, taskId: newTaskId, payload: newPayload };
            }
            return qItem;
          });
          await AsyncStorage.setItem(QUEUE_KEY, JSON.stringify(mappedQueue));
        }
      } catch (e) {
        console.log('Sync: error remapping tempTripId:', e);
      }

      break;
    }

    case 'end_trip': {
      const { endTrip, getActiveTrip, getTripById, cleanupAllOrphanedTrips: _cleanup } = require('./tripService');
      const { addOdometerReading, uploadOdometerPhoto } = require('./fuelService');
      const { db } = require('./firebase');
      const { doc, setDoc, collection, query, where, getDocs, updateDoc } = require('firebase/firestore');

      const realTripId = taskId; // This will already be remapped to the real ID by step 5 above!
      const { endOdometer, photoUri, location, driverId: payloadDriverId, driverName: payloadDriverName } = payload;

      let driverId = (payloadDriverId as string) || '';
      let driverName = (payloadDriverName as string) || '';

      if (!driverId && realTripId) {
        try {
          const tripObj = await getTripById(realTripId);
          if (tripObj) {
            driverId = tripObj.driverId;
            driverName = tripObj.driverName;
          }
        } catch {}
      }

      // 1. Create end odometer reading
      try {
        const readingId = await addOdometerReading({
          driverId: driverId,
          driverName: driverName,
          reading: endOdometer as number,
          type: 'trip_end',
          location: (location as any) || undefined,
          tripId: realTripId,
          timestamp: Date.now(),
          verified: false,
        });

        if (photoUri && ((photoUri as string).startsWith('file://') || (photoUri as string).startsWith('/'))) {
          try {
            await uploadOdometerPhoto(readingId, photoUri as string);
          } catch (e) {
            console.log('Sync: failed to upload end odometer photo:', e);
          }
        }
      } catch (e) {
        console.log('Sync: failed to create end odometer reading:', e);
      }

      // 2. End the trip session on Firestore
      //    If the specific trip ID doesn't exist (temp ID wasn't remapped), find it by driverId
      let tripEnded = false;
      try {
        await endTrip(realTripId, endOdometer as number);
        tripEnded = true;
      } catch (e: any) {
        console.log(`Sync: endTrip(${realTripId}) failed: ${e?.message}. Trying by driverId...`);
        // Fallback: find the driver's active trip and end it
        if (driverId) {
          try {
            const activeTrip = await getActiveTrip(driverId);
            if (activeTrip && activeTrip.id) {
              await endTrip(activeTrip.id, endOdometer as number);
              tripEnded = true;
              console.log(`Sync: ended trip ${activeTrip.id} via driverId fallback`);
            }
          } catch (e2: any) {
            console.log(`Sync: fallback endTrip also failed: ${e2?.message}`);
          }
        }
      }

      // 3. CRITICAL: Cancel ALL remaining active trips for this driver
      //    This ensures no orphaned trips remain
      if (driverId) {
        try {
          const q = query(
            collection(db, 'tripSessions'),
            where('driverId', '==', driverId),
            where('status', '==', 'active'),
          );
          const snap = await getDocs(q);
          for (const d of snap.docs) {
            try {
              await updateDoc(doc(db, 'tripSessions', d.id), {
                status: 'cancelled',
                endTime: Date.now(),
              });
              console.log(`🧹 Cancelled orphaned trip ${d.id} for driver ${driverId}`);
            } catch {}
          }
        } catch (e) {
          console.log('Sync: failed to clean up orphaned trips:', e);
        }
      }

      // 4. Mark driver as offline
      if (driverId) {
        try {
          await setDoc(
            doc(db, 'drivers', driverId),
            { isOnline: false },
            { merge: true }
          );
        } catch {}
      }

      // 5. Remove active trip local cache AND set a trip-ended marker
      //    The marker prevents offlineGetActiveTrip from re-fetching the trip
      //    from the network during the brief window before Firestore propagates
      try {
        await AsyncStorage.removeItem('@pickpack_active_trip');
        await AsyncStorage.setItem('@pickpack_trip_just_ended', String(Date.now()));
      } catch {}

      break;
    }

    case 'add_odometer_reading': {
      const { addOdometerReading, uploadOdometerPhoto } = require('./fuelService');
      const { reading, photoUri } = payload as any;

      const readingId = await addOdometerReading(reading);

      if (photoUri && (photoUri.startsWith('file://') || photoUri.startsWith('/'))) {
        try {
          await uploadOdometerPhoto(readingId, photoUri);
        } catch (e) {
          console.log('Sync: standalone odometer photo upload failed:', e);
        }
      }
      break;
    }

    default:
      throw new Error(`Unknown offline action: ${action}`);
  }
}

// ═══════════════════════════════════════════════════════════════════
// 4. CLEANUP — call on logout
// ═══════════════════════════════════════════════════════════════════

/** Clear all offline data (call on logout) */
export async function clearAllOfflineData(): Promise<void> {
  await Promise.all([
    clearQueue(),
    clearTaskCache(),
    AsyncStorage.removeItem(LAST_SYNC_KEY),
    AsyncStorage.removeItem('@pickpack_active_trip'),
    AsyncStorage.removeItem('@pickpack_trip_just_ended'),
  ]);
}
