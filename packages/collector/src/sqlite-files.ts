import { chmodSync, closeSync, openSync, renameSync } from 'node:fs'
import Database from 'better-sqlite3'

const OWNER_ONLY_MODE = 0o600
const databaseFileSuffixes = ['', '-wal', '-shm']

function isFileBacked(dbPath: string): boolean {
  return dbPath !== ':memory:' && dbPath !== ''
}

function createWithOwnerOnlyAccess(dbPath: string): void {
  if (process.platform === 'win32') return
  try {
    closeSync(openSync(dbPath, 'a', OWNER_ONLY_MODE))
  } catch {
  }
}

export function restrictDatabaseFiles(dbPath: string): void {
  if (process.platform === 'win32' || !isFileBacked(dbPath)) return
  for (const suffix of databaseFileSuffixes) {
    try {
      chmodSync(`${dbPath}${suffix}`, OWNER_ONLY_MODE)
    } catch {
    }
  }
}

function isHealthy(db: Database.Database): boolean {
  const result = db.pragma('integrity_check') as Array<{ integrity_check: string }>
  return result[0]?.integrity_check === 'ok'
}

function openFile(dbPath: string): Database.Database {
  createWithOwnerOnlyAccess(dbPath)
  restrictDatabaseFiles(dbPath)
  return new Database(dbPath)
}

export function openDatabase(dbPath: string): { db: Database.Database; recovered: boolean } {
  if (!isFileBacked(dbPath)) return { db: new Database(dbPath), recovered: false }
  try {
    const db = openFile(dbPath)
    if (isHealthy(db)) return { db, recovered: false }
    db.close()
  } catch {
  }
  renameSync(dbPath, `${dbPath}.corrupt-${Date.now()}`)
  return { db: openFile(dbPath), recovered: true }
}
