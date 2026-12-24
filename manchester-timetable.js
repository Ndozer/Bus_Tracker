const { parentPort } = require('node:worker_threads');
const { readFile, stat, mkdir, rename, rm } = require('node:fs/promises');
const { createWriteStream } = require('node:fs');
const { pipeline } = require('node:stream/promises');
const { inflateRawSync } = require('node:zlib');
const { join } = require('node:path');

const cache = join(__dirname, '.transit-cache');
const feeds = {
    bee: 'https://odata.tfgm.com/opendata/downloads/TfGMgtfsnew.zip',
    rail: 'https://github.com/planarnetwork/gb-transit/releases/latest/download/gtfs-national-rail-only.zip'
};
const loaded = new Map();
const DAY = 86400;
const londonClock = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
});

function localNow() {
    const p = Object.fromEntries(londonClock.formatToParts(new Date()).map(part => [part.type, part.value]));
    return Date.parse(p.year + '-' + p.month + '-' + p.day + 'T' + p.hour + ':' + p.minute + ':' + p.second + 'Z') / 1000;
}

function formatTime(seconds) {
    return new Date(seconds * 1000).toISOString().slice(0, 19);
}

function gtfsDate(seconds) {
    return formatTime(seconds).slice(0, 10).replaceAll('-', '');
}

function seconds(value) {
    if (!value) return NaN;
    const [h, m, s] = value.split(':').map(Number);
    return h * 3600 + m * 60 + s;
}

async function archive(name) {
    await mkdir(cache, { recursive: true });
    const path = join(cache, name + '.zip');
    const temp = path + '.' + process.pid + '.download';
    const existing = await stat(path).catch(() => null);
    if (existing && Date.now() - existing.mtimeMs < DAY * 1000) return readFile(path);
    try {
        const response = await fetch(feeds[name], { signal: AbortSignal.timeout(180000) });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        await pipeline(response.body, createWriteStream(temp));
        const bytes = await readFile(temp);
        zipFiles(bytes); // Verify the archive before replacing the previous copy.
        await rename(temp, path);
        return bytes;
    } catch (error) {
        await rm(temp, { force: true });
        if (existing) return readFile(path);
        throw new Error((name === 'bee' ? 'TfGM' : 'National Rail') + ' timetable download unavailable. Try again shortly.');
    }
}

// GTFS archives use ordinary ZIP entries. Read only the CSV tables needed by the planner.
function zipFiles(bytes) {
    let end = bytes.length - 22;
    while (end >= Math.max(0, bytes.length - 65557) && bytes.readUInt32LE(end) !== 0x06054b50) end--;
    if (end < Math.max(0, bytes.length - 65557)) throw new Error('Invalid timetable ZIP.');
    const files = new Map();
    let offset = bytes.readUInt32LE(end + 16);
    const count = bytes.readUInt16LE(end + 10);
    for (let i = 0; i < count; i++) {
        if (bytes.readUInt32LE(offset) !== 0x02014b50) throw new Error('Invalid ZIP directory.');
        const length = bytes.readUInt16LE(offset + 28);
        const name = bytes.toString('utf8', offset + 46, offset + 46 + length).split('/').at(-1);
        const size = bytes.readUInt32LE(offset + 20);
        const method = bytes.readUInt16LE(offset + 10);
        const local = bytes.readUInt32LE(offset + 42);
        const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
        files.set(name, () => {
            const data = bytes.subarray(start, start + size);
            if (method === 0) return data.toString('utf8');
            if (method === 8) return inflateRawSync(data).toString('utf8');
            throw new Error('Unsupported timetable ZIP compression.');
        });
        offset += 46 + length + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
    }
    return files;
}

function csvFields(line) {
    if (!line.includes('"')) return line.split(',');
    const fields = [];
    let value = '';
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
        const char = line[i];
        if (char === '"') {
            if (quoted && line[i + 1] === '"') { value += '"'; i++; }
            else quoted = !quoted;
        } else if (char === ',' && !quoted) {
            fields.push(value); value = '';
        } else value += char;
    }
    fields.push(value);
    return fields;
}

function table(files, name, visit, required = true) {
    const read = files.get(name + '.txt');
    if (!read) {
        if (required) throw new Error('Missing GTFS table ' + name);
        return;
    }
    const text = read();
    let start = text.indexOf('\n') + 1;
    if (!start) return;
    const header = csvFields(text.slice(0, start - 1).replace(/^\uFEFF/, '').replace(/\r$/, ''));
    const columns = Object.fromEntries(header.map((name, index) => [name, index]));
    while (start < text.length) {
        let end = text.indexOf('\n', start);
        if (end === -1) end = text.length;
        const line = text.slice(start, end).replace(/\r$/, '');
        if (line) visit(csvFields(line), columns);
        start = end + 1;
    }
}

function modeFor(type) {
    const n = Number(type);
    if (n === 3 || n === 11 || (n >= 700 && n < 800)) return 'bus';
    if (n === 0 || (n >= 900 && n < 1000)) return 'tram';
    if (n === 2 || (n >= 100 && n < 200)) return 'train';
    if (n === 1 || (n >= 400 && n < 500)) return 'tube';
    if (n === 5) return 'tram';
    return null;
}

function allowed(mode, selection) {
    return selection === 'all' || (selection === 'bus' ? mode === 'bus' : ['train', 'tube'].includes(mode));
}

function distance(a, b) {
    const lat = (a[0] - b[0]) * 111195;
    const lon = (a[1] - b[1]) * 111195 * Math.cos((a[0] + b[0]) * Math.PI / 360);
    return Math.hypot(lat, lon);
}

function walkSeconds(metres) {
    // Estimate a 1.3m/s walking speed with a 30% distance allowance for indirect streets.
    return Math.ceil(metres);
}

async function load(name, day) {
    const previous = loaded.get(name);
    if (previous?.day === day) return previous.data;
    const promise = build(name, day);
    loaded.set(name, { day, data: promise });
    try {
        return await promise;
    } catch (error) {
        if (loaded.get(name)?.data === promise) loaded.delete(name);
        throw error;
    }
}

async function build(name, day) {
    const files = zipFiles(await archive(name));
    const dates = [day - DAY, day, day + DAY];
    const active = new Map();
    const dateStrings = dates.map(gtfsDate);
    const days = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
    table(files, 'calendar', (r, c) => {
        const values = dates.filter((date, index) => dateStrings[index] >= r[c.start_date] &&
            dateStrings[index] <= r[c.end_date] && r[c[days[new Date(date * 1000).getUTCDay()]]] === '1');
        if (values.length) active.set(r[c.service_id], new Set(values));
    }, false);
    table(files, 'calendar_dates', (r, c) => {
        const index = dateStrings.indexOf(r[c.date]);
        if (index < 0) return;
        const id = r[c.service_id];
        if (!active.has(id)) active.set(id, new Set());
        if (r[c.exception_type] === '1') active.get(id).add(dates[index]);
        else if (r[c.exception_type] === '2') active.get(id).delete(dates[index]);
    }, false);
    if (!active.size) throw new Error('No current service dates in ' + name + ' timetable.');

    const agencies = new Map();
    table(files, 'agency', (r, c) => agencies.set(r[c.agency_id], r[c.agency_name]), false);
    const routes = new Map();
    table(files, 'routes', (r, c) => {
        const mode = modeFor(r[c.route_type]);
        if (mode) routes.set(r[c.route_id], {
            mode, operator: agencies.get(r[c.agency_id]) || '', line: r[c.route_short_name] || r[c.route_long_name] || (mode === 'train' ? 'National Rail' : mode)
        });
    });
    const stops = new Map();
    table(files, 'stops', (r, c) => {
        const lat = Number(r[c.stop_lat]), lon = Number(r[c.stop_lon]);
        if (lat >= 53.26 && lat <= 53.75 && lon >= -2.83 && lon <= -1.82) {
            const id = name + ':' + r[c.stop_id];
            stops.set(id, { id, name: r[c.stop_name], code: r[c.stop_code], coords: [lat, lon], modes: new Set() });
        }
    });
    const trips = new Map();
    table(files, 'trips', (r, c) => {
        const route = routes.get(r[c.route_id]), service = active.get(r[c.service_id]);
        if (route && service?.size) trips.set(r[c.trip_id], {
            id: name + ':' + r[c.trip_id], route, dates: [...service], destination: r[c.trip_headsign], calls: []
        });
    });
    table(files, 'stop_times', (r, c) => {
        const trip = trips.get(r[c.trip_id]);
        if (!trip) return;
        const stop = stops.get(name + ':' + r[c.stop_id]);
        if (!stop) return;
        const arrival = seconds(r[c.arrival_time]), departure = seconds(r[c.departure_time]);
        if (!Number.isFinite(arrival) || !Number.isFinite(departure)) return;
        trip.calls.push({ stop, arrival, departure, sequence: Number(r[c.stop_sequence]),
            pickup: r[c.pickup_type] !== '1', dropoff: r[c.drop_off_type] !== '1' });
    });
    const services = [];
    for (const trip of trips.values()) {
        if (trip.calls.length < 2) continue;
        trip.calls.sort((a, b) => a.sequence - b.sequence);
        for (const call of trip.calls) call.stop.modes.add(trip.route.mode);
        services.push(trip);
    }
    if (!services.length) throw new Error('No current scheduled services in ' + name + ' timetable.');
    return { stops: [...stops.values()].filter(s => s.modes.size), services };
}

async function network(selection, now) {
    const day = Math.floor(now / DAY) * DAY;
    const names = selection === 'bus' ? ['bee'] : selection === 'train' ? ['rail'] : ['bee', 'rail'];
    const datasets = await Promise.all(names.map(name => load(name, day)));
    return {
        stops: datasets.flatMap(data => data.stops).filter(stop => [...stop.modes].some(mode => allowed(mode, selection))),
        services: datasets.flatMap(data => data.services).filter(trip => allowed(trip.route.mode, selection))
    };
}

function nearby(stops, coords, radius) {
    return stops.map(stop => ({ stop, distance: distance(stop.coords, coords) }))
        .filter(item => item.distance <= radius).sort((a, b) => a.distance - b.distance);
}

function board(data, id, now) {
    const stop = data.stops.find(stop => stop.id === id || stop.id.startsWith('bee:') && 'bee:' + stop.code === id);
    if (!stop) return { rows: [], warning: 'Choose a stop served by this timetable.' };
    const rows = [];
    for (const trip of data.services) {
        for (let i = 0; i < trip.calls.length - 1; i++) {
            const call = trip.calls[i];
            if (call.stop.id !== stop.id || !call.pickup) continue;
            for (const day of trip.dates) {
                const time = day + call.departure;
                if (time >= now && time <= now + 7200) rows.push({
                    line: trip.route.line, mode: trip.route.mode, time: formatTime(time),
                    destination: trip.destination || trip.calls.at(-1).stop.name, live: false
                });
            }
        }
    }
    rows.sort((a, b) => a.time.localeCompare(b.time));
    const unique = [...new Map(rows.map(row => [[row.line, row.destination, row.time].join('|'), row])).values()];
    return { rows: unique.slice(0, 15), stopCode: stop.modes.has('bus') && !stop.modes.has('tram') ? stop.code : null,
        warning: 'Scheduled departures from published timetables.' };
}

function walking(from, to, start, end) {
    return { mode: 'walking', from: from.name, to: to.name, time: formatTime(start),
        minutes: Math.ceil((end - start) / 60), path: [from.coords, to.coords],
        endpoints: [from.coords, to.coords], approximate: true };
}

function plan(data, origin, destination, now, selection) {
    const start = { name: 'Start', coords: origin };
    const finish = { name: 'Destination', coords: destination };
    const maxWalk = selection === 'bus' ? 900 : 1500;
    const starts = nearby(data.stops, origin, maxWalk).slice(0, 40);
    const ends = new Map(nearby(data.stops, destination, maxWalk).map(item => [item.stop.id, walkSeconds(item.distance)]));
    const connections = [];
    for (const trip of data.services) {
        for (const day of trip.dates) {
            if (day + trip.calls.at(-1).arrival < now || day + trip.calls[0].departure > now + 14400) continue;
            for (let i = 0; i < trip.calls.length - 1; i++) {
                const a = trip.calls[i], b = trip.calls[i + 1];
                const dep = day + a.departure, arr = day + b.arrival;
                if (dep >= now && dep <= now + 14400 && arr >= dep) {
                    connections.push({ trip, day, a, b, dep, arr });
                }
            }
        }
    }
    connections.sort((a, b) => a.dep - b.dep || a.arr - b.arr);
    const reached = new Map();
    const aboard = new Map();
    const candidates = [];
    const transferCache = new Map();
    const grid = new Map();
    function cell(coords) {
        return [Math.floor(coords[0] / .004), Math.floor(coords[1] / .006)];
    }
    for (const stop of data.stops) {
        const key = cell(stop.coords).join(',');
        if (!grid.has(key)) grid.set(key, []);
        grid.get(key).push(stop);
    }
    function transfers(stop) {
        if (transferCache.has(stop.id)) return transferCache.get(stop.id);
        const [x, y] = cell(stop.coords);
        const local = [];
        for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
            local.push(...(grid.get([x + dx, y + dy].join(',')) || []));
        }
        const result = nearby(local, stop.coords, 400).filter(item => item.stop.id !== stop.id);
        transferCache.set(stop.id, result);
        return result;
    }
    function improve(stop, time, node) {
        if (time < (reached.get(stop.id)?.time ?? Infinity)) reached.set(stop.id, { time, node });
    }
    function record(stop, arrival, node) {
        if (ends.has(stop.id)) candidates.push({ arrival: arrival + ends.get(stop.id), stop, node, alight: arrival });
    }
    for (const { stop, distance: metres } of starts) {
        const arrival = now + walkSeconds(metres);
        improve(stop, arrival, { leg: walking(start, stop, now, arrival), prev: null });
    }
    for (const c of connections) {
        const tripKey = c.trip.id + ':' + c.day;
        let state = aboard.get(tripKey);
        const ready = reached.get(c.a.stop.id);
        if (!state && c.a.pickup && ready && ready.time <= c.dep) {
            state = { prev: ready.node, leg: { mode: c.trip.route.mode, line: c.trip.route.line,
                operator: c.trip.route.operator, from: c.a.stop.name, time: formatTime(c.dep),
                path: [c.a.stop.coords], approximate: true }, start: c.dep };
        }
        if (!state) continue;
        // Store an immutable snapshot at each possible alighting stop.
        const leg = { ...state.leg, to: c.b.stop.name, path: [...state.leg.path, c.b.stop.coords],
            minutes: Math.ceil((c.arr - state.start) / 60), endpoints: [state.leg.path[0], c.b.stop.coords] };
        state = { ...state, leg };
        aboard.set(tripKey, state);
        if (!c.b.dropoff) continue;
        const node = { leg, prev: state.prev };
        record(c.b.stop, c.arr, node);
        const buffer = c.trip.route.mode === 'train' ? 180 : 60;
        if (c.arr + buffer >= (reached.get(c.b.stop.id)?.time ?? Infinity)) continue;
        improve(c.b.stop, c.arr + buffer, node);
        for (const { stop, distance: metres } of transfers(c.b.stop)) {
            const arrival = c.arr + walkSeconds(metres);
            improve(stop, arrival + (stop.modes.has('train') ? 180 : 60), { leg: walking(c.b.stop, stop, c.arr, arrival), prev: node });
        }
    }
    candidates.sort((a, b) => a.arrival - b.arrival);
    const unique = new Set();
    const result = [];
    for (const candidate of candidates) {
        const legs = [walking(candidate.stop, finish, candidate.alight, candidate.arrival)];
        for (let node = candidate.node; node; node = node.prev) legs.push(node.leg);
        legs.reverse();
        const key = legs.filter(leg => leg.line).map(leg => leg.mode + ':' + leg.line).join('|');
        if (unique.has(key)) continue;
        unique.add(key);
        result.push({ minutes: Math.ceil((candidate.arrival - now) / 60), end: formatTime(candidate.arrival),
            legs, fare: null, scheduled: true });
        if (result.length === 5) break;
    }
    return result;
}

parentPort.on('message', async ({ id, action, params }) => {
    try {
        const now = localNow();
        const data = await network(params.selection, now);
        let result;
        if (action === 'stops') {
            const found = nearby(data.stops, params.coords, params.selection === 'bus' ? 750 : 2000);
            const closest = params.selection === 'all' ? [
                ...found.filter(item => item.stop.modes.has('bus')).slice(0, 8),
                ...found.filter(item => [...item.stop.modes].some(mode => mode !== 'bus')).slice(0, 8)
            ].sort((a, b) => a.distance - b.distance) : found.slice(0, 12);
            result = [...new Map(closest.map(item => [item.stop.id, item])).values()].map(item => ({ id: item.stop.id, name: item.stop.name, coords: item.stop.coords,
                    mode: [...item.stop.modes].filter(mode => allowed(mode, params.selection)).join(', '), distance: item.distance }));
        } else if (action === 'arrivals') {
            result = board(data, params.stop, now);
        } else {
            result = plan(data, params.from, params.to, now, params.selection);
        }
        parentPort.postMessage({ id, result });
    } catch (error) {
        parentPort.postMessage({ id, error: error.message });
    }
});
