const { createServer } = require('node:http');
const { readFile } = require('node:fs/promises');
const { join } = require('node:path');
const { Worker } = require('node:worker_threads');

try {
    process.loadEnvFile();
} catch (error) {
    if (error.code !== 'ENOENT') throw error;
}

const cities = {
    london: { name: 'London', network: 'Transport for London', lat: 51.5074, lon: -0.1278, bounds: [-0.52, 51.28, 0.34, 51.70] },
    manchester: { name: 'Greater Manchester', network: 'Bee Network', lat: 53.4793, lon: -2.244, bounds: [-2.74, 53.31, -1.9, 53.69] }
};
const files = {
    '/': ['Bus_tracker.html', 'text/html'],
    '/Bus_tracker.html': ['Bus_tracker.html', 'text/html'],
    '/Bus_tracker.js': ['Bus_tracker.js', 'text/javascript'],
    '/styles.css': ['styles.css', 'text/css']
};

function failure(status, message) {
    return Object.assign(new Error(message), { status });
}

function point(lat, lon) {
    if (lat == null || lon == null || lat === '' || lon === '') return null;
    const coords = [Number(lat), Number(lon)];
    return coords.every(Number.isFinite) && Math.abs(coords[0]) <= 90 && Math.abs(coords[1]) <= 180 ? coords : null;
}

function cityPoint(city, lat, lon) {
    const coords = point(lat, lon);
    const [west, south, east, north] = city.bounds;
    if (!coords || coords[0] < south || coords[0] > north || coords[1] < west || coords[1] > east) {
        throw failure(400, 'Choose a location within ' + city.name + '.');
    }
    return coords;
}

async function upstream(base, path, query, provider, headers) {
    const url = new URL(path, base);
    url.search = new URLSearchParams(query);
    try {
        const response = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
        if (!response.ok) {
            const message = response.status === 429 ? ' is busy. Try again shortly.' : ' is temporarily unavailable.';
            throw failure(502, provider + message);
        }
        return await response.json();
    } catch (error) {
        throw error.status ? error : failure(502, provider + ' is temporarily unavailable.');
    }
}

function tfl(path, query = {}) {
    if (process.env.TFL_APP_KEY) query.app_key = process.env.TFL_APP_KEY;
    return upstream('https://api.tfl.gov.uk', path, query, 'TfL');
}

function trans(path, query) {
    const key = process.env.TRANSCAPI_API_KEY;
    if (!key) throw failure(503, 'The server needs a TransCAPI key for this feed.');
    return upstream('https://api.transcapi.com', path, query, 'TransCAPI', { 'X-Api-Key': key });
}

const railModes = new Set(['train', 'rail', 'national-rail', 'tube', 'subway', 'overground', 'dlr', 'elizabeth-line', 'tflrail', 'tram', 'light_rail', 'metro']);
function isWalking(mode) { return mode === 'walking' || mode === 'walk'; }
function isBus(mode) { return mode === 'bus' || mode === 'coach'; }
function matchesMode(mode, selection) {
    return selection === 'bus' ? isBus(mode) : selection === 'train' ? railModes.has(mode) && mode !== 'tram' : isBus(mode) || railModes.has(mode);
}

let timetableWorker;
let requestId = 0;
const pendingTimetable = new Map();
function timetable(action, params) {
    if (!timetableWorker) {
        const worker = new Worker(join(__dirname, 'manchester-timetable.js'));
        timetableWorker = worker;
        worker.on('message', ({ id, result, error }) => {
            const pending = pendingTimetable.get(id);
            if (!pending) return;
            pendingTimetable.delete(id);
            if (error) pending.reject(failure(502, error));
            else pending.resolve(result);
        });
        worker.on('error', error => console.error('Timetable worker:', error.message));
        worker.on('exit', () => {
            if (timetableWorker !== worker) return;
            timetableWorker = undefined;
            for (const pending of pendingTimetable.values()) pending.reject(failure(502, 'Manchester timetable service restarted. Please retry.'));
            pendingTimetable.clear();
        });
    }
    const id = ++requestId;
    return new Promise((resolve, reject) => {
        pendingTimetable.set(id, { resolve, reject });
        timetableWorker.postMessage({ id, action, params });
    });
}

let nextPhotonRequest = 0;
async function places(city, query) {
    if (query.length < 2 || query.length > 120) return [];
    const base = process.env.PHOTON_URL || 'https://photon.komoot.io';
    if (!process.env.PHOTON_URL) {
        if (Date.now() < nextPhotonRequest) throw failure(429, 'Place search is busy. Try again shortly.');
        nextPhotonRequest = Date.now() + 1000;
    }
    const data = await upstream(base, '/api/', { q: query, lat: city.lat, lon: city.lon, bbox: city.bounds.join(','), limit: 6 }, 'Place search');
    return data.features.map(({ properties: p, geometry }) => ({
        name: [p.name || [p.housenumber, p.street].filter(Boolean).join(' ') || p.postcode, p.district, p.city, p.postcode]
            .filter((value, index, values) => value && values.indexOf(value) === index).join(', '),
        coords: point(geometry.coordinates[1], geometry.coordinates[0])
    })).filter(place => place.name && place.coords);
}

function flattenStops(stops) {
    return stops.flatMap(stop => [stop, ...flattenStops(stop.children || [])]);
}

async function nearby(cityId, lat, lon, selection) {
    if (cityId === 'london') {
        if (selection === 'all') {
            const [bus, rail] = await Promise.all([nearby(cityId, lat, lon, 'bus'), nearby(cityId, lat, lon, 'train')]);
            return [...new Map([...bus.slice(0, 8), ...rail.slice(0, 8)].map(stop => [stop.id, stop])).values()]
                .sort((a, b) => a.distance - b.distance);
        }
        const railTypes = 'NaptanMetroStation,NaptanRailStation,NaptanMetroPlatform,NaptanRailPlatform';
        const stopTypes = selection === 'bus' ? 'NaptanPublicBusCoachTram' : selection === 'train' ? railTypes : 'NaptanPublicBusCoachTram,' + railTypes;
        const data = await tfl('/StopPoint', { lat, lon, radius: selection === 'bus' ? 750 : 1500, stopTypes, useStopPointHierarchy: false });
        return [...new Map(flattenStops(data.stopPoints || []).filter(stop => (stop.modes || []).some(mode => matchesMode(mode, selection)))
            .map(stop => [stop.id, { id: stop.id, name: stop.commonName, indicator: stop.stopLetter, coords: point(stop.lat, stop.lon), distance: stop.distance,
                mode: (stop.modes || []).filter(mode => matchesMode(mode, selection)).join(', ') }])).values()]
            .filter(stop => stop.id && stop.coords).sort((a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity)).slice(0, 12);
    }
    return timetable('stops', { selection, coords: [lat, lon] });
}

async function arrivals(cityId, stop, selection) {
    if (!/^[a-z0-9:_ .-]{1,100}$/i.test(stop)) throw failure(400, 'Choose a valid stop.');
    if (cityId === 'london') {
        const data = await tfl('/StopPoint/' + encodeURIComponent(stop) + '/Arrivals');
        return { rows: data.filter(bus => matchesMode(bus.modeName, selection)).map(bus => ({
            line: bus.lineName, mode: bus.modeName, destination: bus.destinationName || bus.towards, time: bus.expectedArrival, live: true
        })) };
    }
    const data = await timetable('arrivals', { selection, stop: stop.includes(':') ? stop : 'bee:' + stop });
    if (selection !== 'train' && process.env.TRANSCAPI_API_KEY && /^[a-z0-9]+$/i.test(data.stopCode || '')) {
        try {
            const liveData = await trans('/v1/bus/stop_timetables/' + data.stopCode + '.json', { live: true, limit: 15 });
            return {
                warning: liveData.live_error ? 'Live estimates are unavailable. Scheduled times are shown where supplied.' : '',
                rows: liveData.departures.filter(bus => bus.status !== 'cancelled').map(bus => ({
                    line: bus.line_name || bus.line, mode: 'bus', destination: bus.destination, time: bus.best_departure_estimate, live: bus.source === 'siri_vm'
                }))
            };
        } catch { /* Fall back to the local timetable. */ }
    }
    data.rows.forEach(row => { row.time = tflJourneyTime(row.time); });
    return data;
}

function tflPath(leg) {
    try {
        return JSON.parse(leg.path?.lineString || '[]').map(pair => point(pair[0], pair[1])).filter(Boolean);
    } catch {
        return [];
    }
}

function decodePolyline(encoded) {
    if (typeof encoded !== 'string') return [];
    const coords = [];
    let index = 0;
    let lat = 0;
    let lon = 0;
    function delta() {
        let value = 0;
        for (let shift = 0; shift <= 30 && index < encoded.length; shift += 5) {
            const byte = encoded.charCodeAt(index++) - 63;
            if (byte < 0 || byte > 63) break;
            value |= (byte & 31) << shift;
            if (byte < 32) return (value >>> 1) ^ -(value & 1);
        }
        throw new Error('Invalid polyline');
    }
    try {
        while (index < encoded.length) {
            lat += delta();
            lon += delta();
            const coordsPair = point(lat / 1e5, lon / 1e5);
            if (!coordsPair) return [];
            coords.push(coordsPair);
        }
        return coords;
    } catch {
        return [];
    }
}

function hopper(legs, price, label, link) {
    if (!legs.length || !legs.every(leg => leg.mode === 'bus')) return null;
    const times = legs.map(leg => Date.parse(leg.time));
    if (legs.length > 1 && (!times.every(Number.isFinite) || times.at(-1) - times[0] >= 60 * 60 * 1000)) return null;
    return { amount: price, label, link };
}

const tflFareLink = 'https://tfl.gov.uk/how-to-pay/check-travel-costs/bus-and-tram-fares';
const beeFareLink = 'https://tfgm.com/tickets-and-passes/bus-tickets';
const londonOffset = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', timeZoneName: 'longOffset' });

function tflJourneyTime(value) {
    if (!value || !/T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(value)) return value;
    const timestamp = Date.parse(value + 'Z');
    if (!Number.isFinite(timestamp)) return value;
    const offset = londonOffset.formatToParts(timestamp).find(part => part.type === 'timeZoneName').value.slice(3);
    return value + (offset || 'Z');
}

async function journeys(cityId, from, to, selection) {
    if (cityId === 'london') {
        const trains = 'tube,overground,national-rail,dlr,elizabeth-line';
        const mode = selection === 'bus' ? 'bus,walking' : selection === 'train' ? trains + ',walking' : 'bus,tram,' + trains + ',walking';
        const data = await tfl('/Journey/JourneyResults/' + from.join(',') + '/to/' + to.join(','), {
            mode, journeyPreference: 'leasttime', alternativeRoutes: true
        });
        return (data.journeys || []).map(journey => {
            const legs = journey.legs.map(leg => ({
                mode: leg.mode.id,
                line: leg.routeOptions?.[0]?.lineIdentifier?.name || leg.routeOptions?.[0]?.name,
                from: leg.departurePoint?.commonName || leg.departurePoint?.name,
                to: leg.arrivalPoint?.commonName || leg.arrivalPoint?.name,
                time: tflJourneyTime(leg.departureTime),
                minutes: leg.duration,
                path: tflPath(leg),
                endpoints: [point(leg.departurePoint?.lat, leg.departurePoint?.lon), point(leg.arrivalPoint?.lat, leg.arrivalPoint?.lon)].filter(Boolean)
            }));
            const price = Date.parse(tflJourneyTime(journey.startDateTime)) >= Date.parse('2026-11-01T04:30:00Z') ? 1.85 : 1.75;
            return {
                minutes: journey.duration, end: tflJourneyTime(journey.arrivalDateTime), legs,
                fare: Number.isFinite(journey.fare?.totalCost)
                    ? { amount: journey.fare.totalCost / 100, label: 'TfL fare estimate', link: legs.some(leg => railModes.has(leg.mode)) ? 'https://tfl.gov.uk/fares/' : tflFareLink }
                    : hopper(legs.filter(leg => leg.mode !== 'walking'), price, 'Adult TfL Hopper estimate', tflFareLink)
            };
        });
    }

    if (process.env.TRANSCAPI_API_KEY && selection !== 'train') {
        try {
            const routes = await transJourneys(from, to, selection);
            if (routes.length) return routes;
        } catch { /* The public timetable does not require a key. */ }
    }
    const routes = await timetable('journeys', { from, to, selection });
    for (const route of routes) {
        route.end = tflJourneyTime(route.end);
        route.legs.forEach(leg => { leg.time = tflJourneyTime(leg.time); });
        const transit = route.legs.filter(leg => !isWalking(leg.mode));
        route.fare = hopper(transit.every(leg => /bee network/i.test(leg.operator || '')) ? transit : [],
            2, 'Adult Bee Bus Hopper estimate', beeFareLink);
    }
    return routes;
}

async function transJourneys(from, to, selection) {
    const data = await trans('/v1/journey.json', {
        from_lat: from[0], from_lon: from[1], to_lat: to[0], to_lon: to[1], modes: '', transit_modes: selection === 'bus' ? '' : 'tram,rail', limit: 5
    });
    return data.itineraries.map(journey => {
        const legs = journey.legs.map(leg => ({
            mode: leg.mode.toLowerCase(),
            line: leg.route?.line, operator: leg.route?.operator, trip: leg.trip_id,
            from: leg.from?.name, to: leg.to?.name,
            time: leg.start_time?.estimated || leg.start_time?.scheduled,
            minutes: Math.ceil(leg.duration_s / 60),
            path: decodePolyline(leg.leg_geometry),
            approximate: leg.leg_geometry_source === 'planner' && leg.transit,
            endpoints: [point(leg.from?.latitude, leg.from?.longitude), point(leg.to?.latitude, leg.to?.longitude)].filter(Boolean)
        }));
        const transit = legs.filter(leg => !isWalking(leg.mode));
        const fromFeed = Number.isFinite(journey.fare?.amount_gbp)
            ? { amount: journey.fare.amount_gbp, label: journey.fare.complete ? 'Adult fare estimate' : 'Partial fare estimate', link: beeFareLink }
            : null;
        return {
            minutes: Math.ceil(journey.duration_s / 60),
            end: journey.legs.at(-1)?.end_time?.estimated || journey.end_time,
            legs,
            fare: hopper(transit.every(leg => /bee network/i.test(leg.operator || '')) ? transit : [], 2, 'Adult Bee Bus Hopper estimate', beeFareLink) || fromFeed
        };
    });
}

async function vehicles(lat, lon, line) {
    const query = { lat, lon, radius: 5000, limit: 70 };
    if (line) query.line = line;
    const data = await trans('/v1/bus/vehicles.json', query);
    return data.member.filter(bus => !bus.stale && bus.line && point(bus.latitude, bus.longitude)).map(bus => ({
        id: bus.vehicle_id, line: bus.line, destination: bus.destination, trip: bus.trip_id,
        coords: point(bus.latitude, bus.longitude), time: bus.recorded_at
    }));
}

async function api(url) {
    const query = url.searchParams;
    if (url.pathname === '/api/config') return { cities, positions: Boolean(process.env.TRANSCAPI_API_KEY) };
    const id = query.get('city');
    const city = Object.hasOwn(cities, id) ? cities[id] : null;
    if (!city) throw failure(400, 'Select a supported city.');
    const selection = query.get('mode') || 'bus';
    if (!['bus', 'train', 'all'].includes(selection)) throw failure(400, 'Choose a valid travel mode.');
    switch (url.pathname) {
        case '/api/places': return places(city, (query.get('q') || '').trim());
        case '/api/stops': return nearby(id, ...cityPoint(city, query.get('lat'), query.get('lon')), selection);
        case '/api/arrivals': return arrivals(id, query.get('stop') || '', selection);
        case '/api/vehicles': return vehicles(...cityPoint(city, query.get('lat'), query.get('lon')), (query.get('line') || '').slice(0, 24));
        case '/api/journeys': {
            const from = cityPoint(city, query.get('fromLat'), query.get('fromLon'));
            const to = cityPoint(city, query.get('toLat'), query.get('toLon'));
            const options = await journeys(id, from, to, selection);
            return options.filter(option => option.legs.some(leg => matchesMode(leg.mode, selection)) &&
                    option.legs.every(leg => isWalking(leg.mode) || matchesMode(leg.mode, selection)))
                .sort((a, b) => (Date.parse(a.end) - Date.parse(b.end)) || (a.minutes - b.minutes)).slice(0, 5);
        }
        default: throw failure(404, 'Endpoint not found.');
    }
}

const port = Number(process.env.PORT || 3000);
createServer(async (request, response) => {
    try {
        const url = new URL(request.url, 'http://localhost');
        if (request.method !== 'GET') throw failure(405, 'Use GET for this endpoint.');
        if (Object.hasOwn(files, url.pathname)) {
            const [filename, mime] = files[url.pathname];
            const body = await readFile(join(__dirname, filename));
            response.writeHead(200, { 'Content-Type': mime + '; charset=utf-8' }).end(body);
            return;
        }
        const result = await api(url);
        response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(result));
    } catch (error) {
        if (!error.status) console.error(error.name, error.message);
        response.writeHead(error.status || 500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
            .end(JSON.stringify({ error: error.status ? error.message : 'The server could not complete this request.' }));
    }
}).listen(port, '127.0.0.1', () => console.log('Bus Tracker is running at http://localhost:' + port));
