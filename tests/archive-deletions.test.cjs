const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const slice = (start, end) => html.slice(html.indexOf(start), html.indexOf(end));
const code = slice('            function archiveCollection(', '            function cloudErrorMessage(') +
    slice('            function mergeArchiveEntries(', '            async function activateUser(');

function harness(initialDocuments = {}, local = {}) {
    const docs = new Map(Object.entries(initialDocuments));
    const storage = {};
    const user = { uid: 'user1' };
    const state = {
        archive: [], deletedArchiveIds: [], pendingArchiveDeletions: [],
        settings: {}, goals: {}, largeText: false, ...local
    };
    const context = {
        db: {}, userStoragePrefix: 'user_', legacyStorageKey: 'legacy',
        defaults: { settings: {}, goals: {} },
        currentUser: user, state, cloudReady: false, archiveDeletionSync: null,
        archiveDeletionUnsubscribe: null, navigator: { onLine: true },
        localStorage: {
            getItem(key) { return storage[key] || null; },
            setItem(key, value) { storage[key] = value; }
        },
        doc: (_db, ...parts) => parts.join('/'),
        collection: (_db, ...parts) => parts.join('/'),
        query: value => value,
        getDoc: async key => ({ exists: () => docs.has(key), data: () => docs.get(key) }),
        getDocs: async key => snapshot(key),
        getDocsFromServer: async key => snapshot(key),
        onSnapshot(_query, onData) { context.deliverDeletions = onData; return () => {}; },
        writeBatch() {
            const operations = [];
            return {
                set(key, value) { operations.push(() => docs.set(key, value)); },
                delete(key) { operations.push(() => docs.delete(key)); },
                async commit() { operations.forEach(operation => operation()); }
            };
        },
        async runTransaction(_db, callback) {
            const operations = [];
            const result = await callback({
                get: async key => ({ exists: () => docs.has(key) }),
                set: (key, value) => operations.push(() => docs.set(key, value))
            });
            operations.forEach(operation => operation());
            return result;
        },
        loadState: () => structuredClone(state),
        normalizeStateData: value => value,
        localDateKey: () => '2026-12-30',
        userDoc: value => 'users/' + value.uid,
        dayDoc: (value, date) => 'users/' + value.uid + '/days/' + date,
        isRecord: value => value !== null && typeof value === 'object' && !Array.isArray(value),
        save() { storage.user_user1 = JSON.stringify(context.state); return true; },
        render() {}, toast() {}, console, serverTimestamp: () => null,
        setDoc: async (key, value) => docs.set(key, value)
    };
    function snapshot(prefix) {
        const children = [...docs.entries()].filter(([key]) =>
            key.startsWith(prefix + '/') && !key.slice(prefix.length + 1).includes('/'));
        return { docs: children.map(([key, data]) => ({ id: key.slice(prefix.length + 1), data: () => data })) };
    }
    vm.createContext(context);
    vm.runInContext(code, context);
    return { context, docs, storage, user };
}

test('delete removes Firestore data and prevents a stale upload from recreating it', async () => {
    const { context: app, docs, user } = harness({ 'users/user1/archive/day1': { id: 'day1' } });
    await app.writeArchiveDeletions(user, ['day1']);
    assert.equal(docs.has('users/user1/archive/day1'), false);
    assert.equal(docs.has('users/user1/archiveDeletions/day1'), true);
    assert.equal(await app.persistArchiveEntry(user, { id: 'day1' }), false);
    assert.equal(docs.has('users/user1/archive/day1'), false);
});

test('an offline deletion remains queued and syncs when connectivity returns', async () => {
    const { context: app, docs } = harness(
        { 'users/user1/archive/day1': { id: 'day1' } },
        { deletedArchiveIds: ['day1'], pendingArchiveDeletions: ['day1'] }
    );
    app.navigator.onLine = false;
    app.syncPendingArchiveDeletions();
    assert.equal(docs.has('users/user1/archive/day1'), true);
    assert.deepEqual(app.state.pendingArchiveDeletions, ['day1']);
    app.navigator.onLine = true;
    app.syncPendingArchiveDeletions();
    await app.archiveDeletionSync;
    assert.equal(docs.has('users/user1/archive/day1'), false);
    assert.equal(app.state.pendingArchiveDeletions.length, 0);
    assert.deepEqual(JSON.parse(app.localStorage.getItem('user_user1')).deletedArchiveIds, ['day1']);
});

test('a stale device filters deleted entries and schedules cleanup of an old client upload', async () => {
    const { context: app, docs, user } = harness({
        'users/user1': {},
        'users/user1/archive/day1': { id: 'day1' },
        'users/user1/archiveDeletions/day1': { deleted: true }
    }, { archive: [{ id: 'day1' }] });
    await app.loadUserData(user);
    assert.equal(app.state.archive.length, 0);
    assert.equal(app.state.pendingArchiveDeletions[0], 'day1');
    app.syncPendingArchiveDeletions();
    await app.archiveDeletionSync;
    assert.equal(docs.has('users/user1/archive/day1'), false);
});

test('failed cloud deletion remains pending for a later retry', async () => {
    const { context: app, docs } = harness(
        { 'users/user1/archive/day1': { id: 'day1' } },
        { deletedArchiveIds: ['day1'], pendingArchiveDeletions: ['day1'] }
    );
    const realBatch = app.writeBatch;
    app.writeBatch = () => ({ set() {}, delete() {}, commit: async () => { throw Error('offline'); } });
    const originalConsole = app.console;
    app.console = { error() {} };
    app.syncPendingArchiveDeletions();
    await app.archiveDeletionSync;
    assert.equal(app.state.pendingArchiveDeletions.length, 1);
    app.writeBatch = realBatch;
    app.console = originalConsole;
    app.syncPendingArchiveDeletions();
    await app.archiveDeletionSync;
    assert.equal(app.state.pendingArchiveDeletions.length, 0);
    assert.equal(docs.has('users/user1/archive/day1'), false);
});

test('pending deletion is flushed before the archive is loaded after restart', async () => {
    const { context: app, docs, user } = harness({
        'users/user1': {},
        'users/user1/archive/day1': { id: 'day1' }
    }, { deletedArchiveIds: ['day1'], pendingArchiveDeletions: ['day1'] });
    await app.loadUserData(user);
    assert.equal(docs.has('users/user1/archive/day1'), false);
    assert.equal(docs.has('users/user1/archiveDeletions/day1'), true);
    assert.equal(app.state.archive.length, 0);
    assert.equal(app.state.pendingArchiveDeletions.length, 0);
});

test('another open device removes entries when deletion metadata arrives', async () => {
    const { context: app, docs, user } = harness(
        { 'users/user1/archive/day1': { id: 'day1' } },
        { archive: [{ id: 'day1' }] }
    );
    app.watchArchiveDeletions(user);
    app.deliverDeletions({ docs: [{ id: 'day1' }] });
    assert.equal(app.state.archive.length, 0);
    await app.archiveDeletionSync;
    assert.equal(docs.has('users/user1/archive/day1'), false);
    assert.equal(docs.has('users/user1/archiveDeletions/day1'), true);
});
