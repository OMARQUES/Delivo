// One-off helper for SEC-SESSIONS-01 migration-from-zero proof on a disposable DB.
// Usage: tsx scripts/disposable-db.mts <create|drop> <dbname>
import postgres from 'postgres'

const [action, name] = process.argv.slice(2)
if (!action || !name || !/^[a-z0-9_]+$/.test(name)) {
  throw new Error('usage: disposable-db.mts <create|drop> <safe_db_name>')
}
const admin = postgres('postgres://postgres:postgres@localhost:5432/postgres', { max: 1, fetch_types: false })
try {
  if (action === 'create') {
    await admin.unsafe(`drop database if exists ${name} with (force)`)
    await admin.unsafe(`create database ${name}`)
    console.log(`created ${name}`)
  } else if (action === 'drop') {
    await admin.unsafe(`drop database if exists ${name} with (force)`)
    console.log(`dropped ${name}`)
  } else {
    throw new Error(`unknown action ${action}`)
  }
} finally {
  await admin.end()
}
