import { MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

let client = null;
let db = null;
let replSet = null;
let mongoMode = 'uninitialized';

const SEVEN_DAYS_SEC = 7 * 24 * 60 * 60;

export async function connectAndInitCollections() {
  if (db) return { client, db, mongoMode };

  const externalUri = process.env.MONGODB_URI;
  const forceMemory = process.env.USE_INMEMORY_MONGO === 'true';

  if (externalUri && !forceMemory) {
    try {
      client = new MongoClient(externalUri, { serverSelectionTimeoutMS: 3500 });
      await client.connect();
      db = client.db(process.env.MONGODB_DB || 'traceloom');
      await db.admin().command({ ping: 1 });
      mongoMode = 'external';
    } catch (err) {
      console.warn(`[DB] External MongoDB unavailable (${err.message}); falling back to MongoMemoryReplSet...`);
      if (client) await client.close().catch(() => {});
      client = null;
      db = null;
    }
  }

  if (!db) {
    replSet = await MongoMemoryReplSet.create({
      binary: { version: '7.0.24' },
      replSet: { name: 'rs0', count: 1, storageEngine: 'wiredTiger' },
    });
    const uri = replSet.getUri('traceloom');
    client = new MongoClient(uri);
    await client.connect();
    db = client.db('traceloom');
    mongoMode = 'in-memory-mongo7';
  }

  // 1. Time-Series `spans` collection bucketed by low-cardinality meta fields + 7-day TTL
  const existing = await db.listCollections({ name: 'spans' }).toArray();
  if (existing.length === 0) {
    await db.createCollection('spans', {
      timeseries: {
        timeField: 'startTime',
        metaField: 'meta',
        granularity: 'seconds',
      },
      expireAfterSeconds: SEVEN_DAYS_SEC,
    });
  }

  await Promise.all([
    db.collection('spans').createIndex({ traceId: 1, startUs: 1 }),
    db.collection('spans').createIndex({ 'meta.serviceName': 1, startTime: -1 }),
    db.collection('trace_summaries').createIndex({ traceId: 1 }, { unique: true }),
    db.collection('trace_summaries').createIndex({ startTime: -1, durationUs: -1 }),
    db.collection('trace_summaries').createIndex({ rootService: 1, startTime: -1 }),
    db.collection('trace_summaries').createIndex({ hasError: 1, startTime: -1 }),
    db
      .collection('trace_summaries')
      .createIndex({ startTime: 1 }, { expireAfterSeconds: SEVEN_DAYS_SEC }),
    db.collection('incidents').createIndex({ createdAt: -1 }),
    db
      .collection('incidents')
      .createIndex({ createdAt: 1 }, { expireAfterSeconds: SEVEN_DAYS_SEC }),
    db.collection('span_logs').createIndex({ traceId: 1, timestamp: 1 }),
    db.collection('span_logs').createIndex({ level: 1, serviceName: 1, timestamp: -1 }),
    db
      .collection('span_logs')
      .createIndex({ timestamp: 1 }, { expireAfterSeconds: SEVEN_DAYS_SEC }),
  ]);

  console.log(`[DB] Initialized TraceLoom collections (${mongoMode})`);
  return { client, db, mongoMode };
}

export async function disconnectDatabase() {
  if (client) {
    await client.close().catch(() => {});
    client = null;
    db = null;
  }
  if (replSet) {
    await replSet.stop().catch(() => {});
    replSet = null;
  }
}

export function getDb() {
  return db;
}

export function getMongoMode() {
  return mongoMode;
}
