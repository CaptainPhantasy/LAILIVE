import pg from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { attachDatabasePool } from '@vercel/functions'
import { createStore } from './store.js'
import { HttpError } from './contracts.js'
import { isPractice } from '../practice.js'

// The practice copy keeps made-up records in memory. It returns here, before the line that
// reads the real records' address, so having that address changes nothing.
const practice = isPractice() ? await import('../practice-db.js') : null
let store, db
export function getStore() {
  if (practice) return practice.practiceStore
  if (store) return store
  if (!process.env.DATABASE_URL) throw new HttpError(503, 'The inquiry service is not connected yet. Your details have not been saved.')
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 5, connectionTimeoutMillis: 8000, idleTimeoutMillis: 10000 })
  attachDatabasePool(pool)
  db = drizzle(pool)
  store = createStore(db)
  return store
}
export function getDb() {
  if (practice) return practice.practiceDb
  if (!db) getStore()
  return db
}
