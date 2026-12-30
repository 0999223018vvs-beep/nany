const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

process.env.TZ = 'UTC';
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const slice = (start, end) => html.slice(html.indexOf(start), html.indexOf(end));
const code = slice('            function nowTime()', '            function localDateKey(') +
    slice('            function workCost()', '            function childrenLabel(');
const at = (hours, minutes, seconds = 0) => Date.UTC(2026, 11, 30, hours, minutes, seconds);

function calculator(shift, changes = [], now = at(19, 0)) {
    class Clock extends Date {
        constructor(...args) { super(...(args.length ? args : [now])); }
        static now() { return now; }
    }
    const state = {
        shift, childChanges: changes, childrenCountAtStart: 1, childrenCount: 1, isDayOff: false,
        settings: { hourlyRate: 200, hourlyRateTwoChildren: 300 }
    };
    const context = vm.createContext({ Date: Clock, state });
    vm.runInContext(code, context);
    return context;
}

test('multiple pauses exclude idle time while preserving child rate changes', () => {
    const app = calculator({
        status: 'finished', startTime: '07:30', finishTime: '19:00',
        startedAt: at(7, 30), finishedAt: at(19, 0),
        pauses: [{ start: at(9, 0), end: at(15, 0) }, { start: at(17, 0), end: at(18, 0) }]
    }, [{ time: '12:00', childrenCount: 2 }]);
    assert.equal(app.elapsedSeconds(), 4.5 * 3600);
    assert.equal(app.durationMinutes(), 270);
    assert.equal(app.workCost(), 1200);
    assert.deepEqual(Array.from(app.getWorkSegments(), segment => segment.minutes), [90, 120, 60]);
});

test('an open pause freezes time and pay until the shift is finished', () => {
    const app = calculator({
        status: 'active', startTime: '07:30', finishTime: '',
        startedAt: at(7, 30), finishedAt: null, pauses: [{ start: at(9, 0), end: null }]
    });
    assert.equal(app.elapsedSeconds(), 5400);
    assert.equal(app.durationMinutes(), 90);
    assert.equal(app.workCost(), 300);
});

test('seconds on either side of a pause add up before rounding to paid minutes', () => {
    const app = calculator({
        status: 'finished', startTime: '07:30', finishTime: '07:32',
        startedAt: at(7, 30, 10), finishedAt: at(7, 32, 10),
        pauses: [{ start: at(7, 30, 40), end: at(7, 31, 40) }]
    });
    assert.equal(app.elapsedSeconds(), 60);
    assert.equal(app.durationMinutes(), 1);
    assert.equal(app.workCost(), 200 / 60);
});

test('older shifts without pauses keep their manual-time calculation', () => {
    const app = calculator({
        status: 'finished', startTime: '08:00', finishTime: '10:30',
        startedAt: at(8, 0), finishedAt: at(10, 30)
    });
    assert.equal(app.durationMinutes(), 150);
    assert.equal(app.workCost(), 500);
});
