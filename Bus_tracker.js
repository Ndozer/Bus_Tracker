'use strict';

const $ = id => document.getElementById(id);
const citySelect = $('city');
const modeInputs = [...document.querySelectorAll('[name="travel-mode"]')];
const stopSelect = $('stops');
const clock = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
const pounds = new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' });
const featuredPlaces = {
    london: [
        { name: 'Hyde Park Winter Wonderland', coords: [51.50821, -0.159] },
        { name: 'Trafalgar Square', coords: [51.5074, -0.1278] }
    ],
    manchester: [
        { name: 'Etihad Stadium', coords: [53.483135, -2.200941] },
        { name: 'Science and Industry Museum', coords: [53.47726, -2.2547] }
    ]
};
const placeFields = ['from', 'to'].map(id => ({
    input: $(id), list: $(id + '-options'), selected: null, results: [], active: -1
}));
let config;
let cityId;
let area;
let boardCenter;
let watchId;
let userCoords;
let stops = [];
let routes = [];
let selectedRoute = null;
let areaVersion = 0;
let boardVersion = 0;
let vehicleVersion = 0;
let planVersion = 0;
let geoVersion = 0;

function travelMode() {
    return modeInputs.find(input => input.checked).value;
}

function modeLabel(mode) {
    return ({
        bus: 'Bus', coach: 'Coach', train: 'Train', rail: 'Train', 'national-rail': 'Train',
        tube: 'Tube', subway: 'Metro', metro: 'Metro', overground: 'Overground',
        dlr: 'DLR', 'elizabeth-line': 'Elizabeth line', tflrail: 'Elizabeth line',
        tram: 'Tram', light_rail: 'Light rail', walk: 'Walk', walking: 'Walk'
    })[mode] || mode || 'Transit';
}

const map = window.L ? L.map('map', { scrollWheelZoom: false }).setView([51.5074, -0.1278], 14) : null;
let stopLayer, routeLayer, vehicleLayer, userLayer;
const busIcon = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="4" y="3" width="16" height="16" rx="3"/><path d="M4 11h16M7 19v2m10-2v2M8 15h1m6 0h1"/></svg>';
const userIcon = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="7" r="4"/><path d="M4 22v-2a8 8 0 0 1 16 0v2"/></svg>';

if (map) {
    map.attributionControl.setPrefix(false);
    const tiles = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19,
        attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
    }).addTo(map);
    tiles.on('tileerror', () => {
        $('map-error').textContent = 'Some map tiles could not load.';
        $('map-error').hidden = false;
    });
    tiles.on('tileload', () => { $('map-error').hidden = true; });
    stopLayer = L.layerGroup().addTo(map);
    routeLayer = L.layerGroup().addTo(map);
    vehicleLayer = L.layerGroup().addTo(map);
    userLayer = L.layerGroup().addTo(map);
} else {
    $('map-error').hidden = false;
}

function element(tag, className, value) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (value != null) node.textContent = value;
    return node;
}

function localTime(value) {
    const time = Date.parse(value);
    return Number.isFinite(time) ? clock.format(time) : '';
}

async function get(path, params = {}, signal) {
    const query = new URLSearchParams({ city: cityId || citySelect.value, mode: travelMode(), ...params });
    const response = await fetch('/api/' + path + '?' + query, { signal });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    return data;
}

function marker(layer, coords, type, symbol, label) {
    if (!layer) return;
    return L.marker(coords, {
        title: label,
        icon: L.divIcon({ className: '', html: '<span class="map-pin ' + type + '">' + symbol + '</span>', iconSize: [28, 28], iconAnchor: [14, 14] })
    }).addTo(layer).bindPopup(element('span', '', label));
}

function centerParams(coords) {
    return { lat: coords[0].toFixed(5), lon: coords[1].toFixed(5) };
}

function clearPlan() {
    if (selectedRoute) {
        vehicleVersion++;
        vehicleLayer?.clearLayers();
        $('vehicle-status').textContent = '';
    }
    planVersion++;
    $('route-submit').disabled = false;
    $('plan-status').textContent = '';
    $('routes').replaceChildren();
    $('steps').replaceChildren();
    routeLayer?.clearLayers();
    routes = [];
    selectedRoute = null;
}

function closeOptions(field) {
    clearTimeout(field.timer);
    field.controller?.abort();
    field.list.hidden = true;
    field.input.setAttribute('aria-expanded', 'false');
    field.input.removeAttribute('aria-activedescendant');
    field.active = -1;
}

function choosePlace(field, place) {
    field.selected = place;
    field.input.value = place.name;
    closeOptions(field);
    clearPlan();
    previewPlaces();
    if (field === placeFields[0]) {
        boardCenter = place.coords;
        loadStops();
    }
    loadVehicles();
}

function previewPlaces(moveMap = true) {
    routeLayer?.clearLayers();
    const [from, to] = placeFields.map(field => field.selected);
    if (from) marker(routeLayer, from.coords, 'end', 'A', from.name);
    if (to) marker(routeLayer, to.coords, 'end', 'B', to.name);
    if (!map || !moveMap) return;
    if (from && to) {
        map.fitBounds([from.coords, to.coords], { padding: [55, 55], maxZoom: 15 });
    } else if (from || to) {
        map.setView((from || to).coords, 15);
    }
}

function showOptions(field, items, message) {
    field.results = items;
    field.active = -1;
    field.input.removeAttribute('aria-activedescendant');
    field.list.replaceChildren();
    if (!items.length) {
        field.list.append(element('p', '', message || 'No matching places.'));
    }
    items.forEach((place, index) => {
        const option = element('div', '', place.name);
        option.id = field.input.id + '-option-' + index;
        option.setAttribute('role', 'option');
        option.setAttribute('aria-selected', 'false');
        option.addEventListener('pointerdown', event => event.preventDefault());
        option.addEventListener('click', () => choosePlace(field, place));
        field.list.append(option);
    });
    field.list.hidden = false;
    field.input.setAttribute('aria-expanded', 'true');
}

for (const field of placeFields) {
    field.input.addEventListener('input', () => {
        closeOptions(field);
        field.selected = null;
        const hadRoute = Boolean(selectedRoute);
        clearPlan();
        previewPlaces(false);
        if (hadRoute) loadVehicles();
        const q = field.input.value.trim();
        if (q.length < 2) return;
        const words = q.toLowerCase().split(/\s+/);
        const featured = (featuredPlaces[cityId] || []).filter(place =>
            words.every(word => place.name.toLowerCase().includes(word))
        );
        if (featured.length) showOptions(field, featured);
        field.timer = setTimeout(async () => {
            const controller = new AbortController();
            field.controller = controller;
            try {
                const items = await get('places', { q }, controller.signal);
                if (!controller.signal.aborted && field.active < 0) {
                    const combined = [...featured, ...items.filter(item =>
                        !featured.some(place => item.name.toLowerCase().startsWith(place.name.toLowerCase()))
                    )];
                    showOptions(field, combined.slice(0, 6));
                }
            } catch (error) {
                if (!controller.signal.aborted && !featured.length) showOptions(field, [], error.message);
            }
        }, 1050);
    });
    field.input.addEventListener('keydown', event => {
        if (field.list.hidden) return;
        if (event.key === 'Escape') {
            closeOptions(field);
            return;
        }
        const count = field.results.length;
        if (!count) return;
        if (event.key === 'Enter' && field.active >= 0) {
            event.preventDefault();
            choosePlace(field, field.results[field.active]);
        }
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        event.preventDefault();
        const direction = event.key === 'ArrowDown' ? 1 : -1;
        field.active = field.active < 0 ? (direction === 1 ? 0 : count - 1) : (field.active + direction + count) % count;
        const active = field.list.children[field.active];
        for (const option of field.list.children) option.setAttribute('aria-selected', String(option === active));
        field.input.setAttribute('aria-activedescendant', active.id);
        active.scrollIntoView({ block: 'nearest' });
    });
    field.input.addEventListener('blur', () => closeOptions(field));
}

function drawStops() {
    if (!stopLayer) return;
    stopLayer.clearLayers();
    for (const stop of stops) {
        const active = stop.id === stopSelect.value;
        L.circleMarker(stop.coords, {
            radius: active ? 7 : 5, color: '#366e55', weight: 2, fillColor: active ? '#c7ea77' : '#fff', fillOpacity: 1
        }).addTo(stopLayer).bindTooltip(element('span', '', stop.name))
            .on('click', () => {
                stopSelect.value = stop.id;
                drawStops();
                loadArrivals();
            });
    }
}

async function loadStops() {
    const version = ++areaVersion;
    boardVersion++;
    $('departures').replaceChildren();
    stopSelect.disabled = true;
    stopSelect.replaceChildren(new Option('Finding nearby stops…', ''));
    $('departure-status').textContent = cityId === 'manchester' ? 'Loading local timetables (first load may take a minute)…' : '';
    stops = [];
    drawStops();
    try {
        const results = await get('stops', centerParams(boardCenter));
        if (version !== areaVersion) return;
        stops = results;
        if (!stops.length) {
            stopSelect.replaceChildren(new Option('No nearby stops', ''));
            $('departure-status').textContent = 'No stops or stations found nearby for this travel mode.';
            return;
        }
        stopSelect.replaceChildren(...stops.map(stop => new Option(
            stop.name + (stop.indicator ? ' · ' + stop.indicator : '') + (stop.mode ? ' · ' + stop.mode.split(', ').map(modeLabel).join(', ') : ''), stop.id
        )));
        stopSelect.disabled = false;
        drawStops();
        loadArrivals();
    } catch (error) {
        if (version !== areaVersion) return;
        stopSelect.replaceChildren(new Option('Stops unavailable', ''));
        $('departure-status').textContent = error.message;
    }
}

async function loadArrivals() {
    if (!stopSelect.value) return;
    const version = ++boardVersion;
    const status = $('departure-status');
    const list = $('departures');
    status.textContent = 'Updating departures…';
    try {
        const { rows, warning } = await get('arrivals', { stop: stopSelect.value });
        if (version !== boardVersion) return;
        const now = Date.now();
        const upcoming = rows.map(row => ({ ...row, timestamp: Date.parse(row.time) }))
            .filter(row => row.timestamp >= now - 15000)
            .sort((a, b) => a.timestamp - b.timestamp).slice(0, 8);
        list.replaceChildren(...upcoming.map(bus => {
            const item = element('li');
            const direction = element('div');
            direction.append(element('strong', '', bus.destination || 'Destination unavailable'),
                element('small', '', [bus.mode && modeLabel(bus.mode), bus.live ? 'Live prediction' : 'Scheduled'].filter(Boolean).join(' · ')));
            const time = element('div', 'arrival-time');
            const minutes = Math.ceil((bus.timestamp - now) / 60000);
            time.append(element('strong', '', minutes <= 0 ? 'Due' : minutes + ' min'), element('small', '', localTime(bus.time)));
            item.append(element('span', 'line', bus.line || 'Bus'), direction, time);
            return item;
        }));
        status.textContent = [upcoming.length ? '' : 'No upcoming departures reported at this stop.', warning].filter(Boolean).join(' ');
    } catch (error) {
        if (version !== boardVersion) return;
        list.replaceChildren();
        status.textContent = error.message;
    }
}

function withinArea(coords, candidate = area) {
    const [west, south, east, north] = candidate.bounds;
    return coords[0] >= south && coords[0] <= north && coords[1] >= west && coords[1] <= east;
}

async function loadVehicles() {
    const version = ++vehicleVersion;
    const status = $('vehicle-status');
    if (!$('track').checked || travelMode() === 'train' || !config.positions || !map) {
        vehicleLayer?.clearLayers();
        status.textContent = $('track').checked && travelMode() !== 'train' && map ? 'Live GPS positions require a TransCAPI key.' : '';
        return;
    }
    const route = selectedRoute;
    const legs = route?.legs.filter(leg => leg.line && leg.mode === 'bus') || [];
    const trips = new Set(legs.map(leg => leg.trip).filter(Boolean));
    try {
        // Only match an exact planned trip when a shared trip identifier is available.
        const grouped = legs.filter(leg => leg.trip && (leg.path.length || leg.endpoints.length));
        const requests = grouped.length
            ? grouped.map(leg => {
                const path = leg.path.length ? leg.path : leg.endpoints;
                const mid = path[Math.floor(path.length / 2)];
                const center = withinArea(mid) ? mid : boardCenter;
                return get('vehicles', { ...centerParams(center), line: leg.line });
            })
            : [get('vehicles', centerParams(boardCenter))];
        const buses = (await Promise.all(requests)).flat();
        if (version !== vehicleVersion) return;
        const unique = [...new Map(buses.map(bus => [bus.id, bus])).values()];
        const visible = (trips.size ? unique.filter(bus => trips.has(bus.trip)) : unique).slice(0, 70);
        vehicleLayer.clearLayers();
        for (const bus of visible) {
            const label = [bus.line, bus.destination, localTime(bus.time)].filter(Boolean).join(' · ');
            marker(vehicleLayer, bus.coords, 'bus', busIcon, label);
        }
        status.textContent = visible.length
            ? visible.length + (trips.size ? ' bus positions for this journey' : ' nearby bus positions')
            : (trips.size ? 'No GPS position reported for this journey yet.' : 'No nearby bus positions reported.');
    } catch (error) {
        if (version !== vehicleVersion) return;
        vehicleLayer.clearLayers();
        status.textContent = error.message;
    }
}

function showRoute(route) {
    selectedRoute = route;
    vehicleLayer?.clearLayers();
    routeLayer?.clearLayers();
    const from = placeFields[0].selected.coords;
    const to = placeFields[1].selected.coords;
    const bounds = [from, to];
    const steps = element('ol');
    let approximate = false;

    for (const leg of route.legs) {
        const walking = leg.mode === 'walk' || leg.mode === 'walking';
        const path = leg.path.length > 1 ? leg.path : leg.endpoints;
        if (leg.approximate || leg.path.length < 2) approximate = true;
        if (routeLayer && path.length > 1) {
            const dashed = walking || leg.approximate || leg.path.length < 2;
            L.polyline(path, { color: '#fff', weight: 10, opacity: 0.95, interactive: false }).addTo(routeLayer);
            L.polyline(path, { color: walking ? '#3f6084' : '#1357bb', weight: walking ? 4 : 6,
                opacity: 1, dashArray: dashed ? '5 8' : null, interactive: false }).addTo(routeLayer);
            bounds.push(...path);
        }
        const item = element('li');
        const mode = [modeLabel(leg.mode), walking ? '' : leg.line].filter(Boolean).join(' ');
        item.append(element('strong', '', mode), document.createTextNode(
            [localTime(leg.time), [leg.from, leg.to].filter(Boolean).join(' → '),
                Number.isFinite(leg.minutes) ? leg.minutes + ' min' : ''].filter(Boolean).map(value => ' · ' + value).join('')
        ));
        steps.append(item);
    }
    marker(routeLayer, from, 'end', 'A', 'Start');
    marker(routeLayer, to, 'end', 'B', 'Destination');
    if (map) map.fitBounds(bounds, { padding: [40, 40], maxZoom: 16 });
    $('steps').replaceChildren(element('h3', '', 'Journey details'), steps);
    if (route.scheduled) $('steps').append(element('p', '', 'Scheduled timetable. Check the operator for live delays and cancellations.'));
    if (approximate) $('steps').append(element('p', '', 'Some legs have approximate or unavailable map geometry.'));
    if (route.fare?.link) {
        const link = element('a', '', 'Check fare and ticket rules');
        link.href = route.fare.link;
        $('steps').append(link);
    } else if (cityId === 'manchester' && route.legs.some(leg => leg.mode === 'bus')) {
        const link = element('a', '', 'Bee Bus adult Hopper is £2 on eligible services');
        link.href = 'https://tfgm.com/tickets-and-passes/bus-tickets';
        $('steps').append(link);
    }
    for (const [index, button] of [...$('routes').children].entries()) {
        button.setAttribute('aria-pressed', String(routes[index] === route));
    }
    loadVehicles();
}

$('plan').addEventListener('submit', async event => {
    event.preventDefault();
    const [from, to] = placeFields.map(field => field.selected);
    if (!from || !to) {
        $('plan-status').textContent = 'Choose your start and destination from the suggestions.';
        placeFields.find(field => !field.selected).input.focus();
        return;
    }
    if (from.coords.join() === to.coords.join()) {
        $('plan-status').textContent = 'Choose a destination different from your starting point.';
        return;
    }
    clearPlan();
    const version = planVersion;
    previewPlaces(false);
    $('route-submit').disabled = true;
    $('plan-status').textContent = cityId === 'manchester' ? 'Finding routes from published timetables…' : 'Finding routes…';
    try {
        const result = await get('journeys', {
            fromLat: from.coords[0], fromLon: from.coords[1], toLat: to.coords[0], toLon: to.coords[1]
        });
        if (version !== planVersion) return;
        routes = result;
        $('plan-status').textContent = routes.length ? '' : 'No routes were found for this travel mode.';
        $('routes').replaceChildren(...routes.map((route, index) => {
            const button = element('button', 'route-choice');
            button.type = 'button';
            const summary = element('span', 'route-summary');
            summary.append(element('strong', '', (index === 0 ? 'Earliest arrival · ' : '') + route.minutes + ' min'),
                element('strong', '', route.fare ? pounds.format(route.fare.amount) : 'Fare unavailable'));
            const lines = route.legs.filter(leg => leg.line).map(leg => modeLabel(leg.mode) + ' ' + leg.line).join(' → ');
            button.append(summary, element('small', '', [lines, localTime(route.end) && 'Arrive ' + localTime(route.end),
                route.scheduled ? 'Scheduled' : '', route.fare?.label].filter(Boolean).join(' · ')));
            button.addEventListener('click', () => showRoute(route));
            return button;
        }));
        if (routes.length) showRoute(routes[0]);
    } catch (error) {
        if (version === planVersion) $('plan-status').textContent = error.message;
    } finally {
        if (version === planVersion) $('route-submit').disabled = false;
    }
});

$('swap').addEventListener('click', () => {
    if (!area) return;
    const [from, to] = placeFields;
    [from.input.value, to.input.value] = [to.input.value, from.input.value];
    [from.selected, to.selected] = [to.selected, from.selected];
    placeFields.forEach(closeOptions);
    clearPlan();
    boardCenter = from.selected?.coords || [area.lat, area.lon];
    map?.setView(boardCenter, 14);
    previewPlaces();
    loadStops();
    loadVehicles();
});

function stopLocation() {
    geoVersion++;
    if (watchId != null) navigator.geolocation.clearWatch(watchId);
    watchId = undefined;
    userCoords = undefined;
    userLayer?.clearLayers();
    $('location-label').textContent = 'Use my location';
    $('geo-status').hidden = true;
    const cityCenter = [area.lat, area.lon];
    if (placeFields[0].selected?.isUser) {
        placeFields[0].selected = null;
        $('from').value = '';
        boardCenter = cityCenter;
        clearPlan();
        map?.setView(cityCenter, 14);
        loadStops();
        loadVehicles();
    }
    if (placeFields[1].selected?.isUser) {
        placeFields[1].selected = null;
        $('to').value = '';
        clearPlan();
        loadVehicles();
    }
}

$('locate').addEventListener('click', () => {
    if (!config) return;
    if (watchId != null) {
        stopLocation();
        return;
    }
    const status = $('geo-status');
    status.hidden = false;
    if (!navigator.geolocation) {
        status.textContent = 'Location access is unavailable in this browser.';
        return;
    }
    status.textContent = 'Looking for your location…';
    $('location-label').textContent = 'Stop sharing location';
    const version = ++geoVersion;
    watchId = navigator.geolocation.watchPosition(({ coords }) => {
        if (version !== geoVersion) return;
        const firstFix = !userCoords;
        userCoords = [coords.latitude, coords.longitude];
        const localCity = Object.entries(config.cities).find(([, candidate]) => withinArea(userCoords, candidate));
        userLayer?.clearLayers();
        marker(userLayer, userCoords, 'user', userIcon, 'Your location');
        if (!localCity) {
            status.hidden = false;
            status.textContent = 'Your location is outside the supported cities. Enter a starting point to plan a journey.';
            return;
        }
        status.hidden = true;
        if (firstFix || placeFields[0].selected?.isUser) {
            if (cityId !== localCity[0]) {
                citySelect.value = localCity[0];
                switchCity(false);
            }
            const place = { name: 'Current location', coords: userCoords, isUser: true };
            if (!firstFix && placeFields[0].selected?.isUser) {
                placeFields[0].selected = place;
                return;
            }
            map?.setView(userCoords, 15);
            choosePlace(placeFields[0], place);
        }
    }, error => {
        if (version !== geoVersion) return;
        if (error.code === 1) stopLocation();
        status.hidden = false;
        status.textContent = error.code === 1 ? 'Location permission was denied.' : 'Waiting for a location fix. You can enter a starting point instead.';
    }, { enableHighAccuracy: true, timeout: 12000, maximumAge: 15000 });
});

function switchCity(refresh = true) {
    cityId = citySelect.value;
    area = config.cities[cityId];
    boardCenter = [area.lat, area.lon];
    $('network').replaceChildren(element('span'), document.createTextNode(area.network));
    for (const field of placeFields) {
        closeOptions(field);
        field.selected = null;
        field.input.value = '';
    }
    $('featured-places').replaceChildren(...featuredPlaces[cityId].map(place => {
        const button = element('button', 'featured-place', place.name);
        button.type = 'button';
        button.addEventListener('click', () => choosePlace(placeFields[1], place));
        return button;
    }));
    clearPlan();
    vehicleLayer?.clearLayers();
    map?.setView(boardCenter, 14);
    if (refresh) {
        loadStops();
        loadVehicles();
    }
}

citySelect.addEventListener('change', () => { if (config) switchCity(); });
for (const input of modeInputs) {
    input.addEventListener('change', () => {
        if (!config) return;
        clearPlan();
        previewPlaces(false);
        loadStops();
        loadVehicles();
        if (placeFields.every(field => field.selected)) $('plan').requestSubmit();
    });
}
$('country').addEventListener('change', () => {
    if (!config) return;
    citySelect.replaceChildren(...Object.entries(config.cities).map(([id, city]) => new Option(city.name, id)));
    switchCity();
});
stopSelect.addEventListener('change', () => {
    $('departures').replaceChildren();
    drawStops();
    loadArrivals();
});
$('refresh').addEventListener('click', () => {
    if (!config) return;
    if (stopSelect.value) loadArrivals();
    else loadStops();
    loadVehicles();
});
$('track').addEventListener('change', () => { if (config) loadVehicles(); });

get('config').then(data => {
    config = data;
    switchCity();
    setInterval(() => {
        if (document.visibilityState === 'visible') {
            loadArrivals();
            loadVehicles();
        }
    }, 30000);
}).catch(error => {
    $('departure-status').textContent = 'Cannot connect to the Bus Tracker server. ' + error.message;
});
