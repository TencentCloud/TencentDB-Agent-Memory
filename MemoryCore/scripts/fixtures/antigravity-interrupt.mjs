// Preloaded only into the disposable HTTP-test Core. Keep the real writes, but
// let the parent kill the process at a precise durability boundary via IPC.
const Store = process.env.TDAI_METADATA_MONGO_URI
  ? (await import('../../src/metadata/store/mongodb-adapter.ts')).MongoMetadataStore
  : (await import('../../src/metadata/store/sqlite-adapter.ts')).SqliteMetadataStore;

let pauseAt;
process.on('message', (point) => {
  pauseAt = point;
  process.send('armed');
});

async function pause(point) {
  if (pauseAt !== point) return;
  pauseAt = undefined;
  process.send(point);
  await new Promise(() => {}); // The parent sends SIGKILL, no graceful shutdown.
}

const { insertNativeState, replaceNativeState } = Store.prototype;
Store.prototype.insertNativeState = async function (key, value) {
  const inserted = await insertNativeState.call(this, key, value);
  if (inserted && JSON.parse(value).status === 'in_progress') await pause('claimed');
  return inserted;
};
Store.prototype.replaceNativeState = async function (key, expected, value) {
  const committing = JSON.parse(value)?.status === 'committed';
  if (committing) await pause('written');
  const changed = await replaceNativeState.call(this, key, expected, value);
  if (committing && changed) await pause('committed');
  return changed;
};
