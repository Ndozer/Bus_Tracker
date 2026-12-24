# Bus Tracker

A public transport dashboard for London and Greater Manchester with bus and train journey planning, departures, and an interactive street map.

## Run locally

Use Node.js 22 or later. The server has no npm dependencies. Copy the example configuration once, then start the server.

```powershell
Copy-Item .env.example .env
node server.js
```

Open [the dashboard](http://localhost:3000/). Set `PORT` in `.env` if you need a different port. The server needs internet access to query the transport and place search providers. Keep API keys in the local `.env` file.

**API keys are optional for basic journey planning in both cities.** Manchester uses scheduled timetables when no TransCAPI key is configured. Live GPS tracking remains available with a TransCAPI key.

## Plan a journey

1. Select your country and city. The current coverage is London and Greater Manchester in the United Kingdom.
2. Select **Bus & rail**, **Bus only**, or **Train only**. The combined option includes trams and other supported rail services. Train only includes London Underground, Overground, Elizabeth line and DLR.
3. Choose a starting point from the search suggestions or select **Use my location**. Location sharing requires localhost or HTTPS and permission in your browser.
4. Choose a destination from search or the popular destinations below the input. London includes Hyde Park Winter Wonderland. Greater Manchester includes Etihad Stadium and the Science and Industry Museum.
5. Select **Find routes**. Journeys are ordered by earliest arrival. Select one to see the route, walking legs, transfers, and available fare estimate. Changing travel mode refreshes the departure board and recalculates an existing journey search.

Choose a stop under **Nearby departures** to see live predictions and scheduled times. Departures and reported bus positions refresh every 30 seconds while the tab is visible. The street map shows your selected endpoints, bus markers when the feed reports positions, and your location when sharing is active.

If you have just selected Greater Manchester, allow the first timetable download and import to finish. If the provider is temporarily unavailable, use the refresh button to retry.

## Data and configuration

- **London** uses the [TfL Unified API](https://api-portal.tfl.gov.uk/) for stop arrivals and journey planning. Set `TFL_APP_KEY` for registered API access.
- **Greater Manchester, without an API key** uses [TfGM's published GTFS timetables](https://www.data.gov.uk/dataset/c3ca6469-7955-4a57-8bfc-58ef2361b797/gm-public-transport-schedules-gtfs) for buses and trams and [GB transit's National Rail GTFS](https://planarnetwork.github.io/gb-transit/feeds/) for trains. The server downloads the archives on demand and caches them in the ignored `.transit-cache/` directory. The first load can take a minute or more (approximately 100 MB for both feeds). Timetables refresh when a new day is used and the cached download is older than 24 hours. Journeys use scheduled services, calendar exceptions including bank holidays, and estimated walking connections. Local route lines connect calling stops and are marked approximate.
- **Optional live data** uses [TransCAPI](https://www.transcapi.com/docs). Set `TRANSCAPI_API_KEY` for reporting bus GPS positions, available live bus departures, and additional Manchester journey results. The timetable fallback also works if that service is unavailable.
- **Map and search** use Leaflet with OpenStreetMap street tiles and Photon. The public tile and Photon services are intended for low-volume use. Set `PHOTON_URL` to the origin of your own search instance for higher volume. Popular destinations are built in and available while place search is offline.
- **Fares** show an adult estimate when the provider supplies one or the journey qualifies for a known fare. Bee Bus Hopper estimates apply to services the provider identifies as Bee Network. Check [Bee Network fares](https://tfgm.com/tickets-and-passes/bus-tickets) and [TfL fares](https://tfl.gov.uk/how-to-pay/check-travel-costs/bus-and-tram-fares) for eligibility and ticket rules.
- **GPS coverage** depends on the feed. Manchester journey markers are matched by trip ID when supplied. London displays nearby reporting buses because the TfL journey response does not identify the specific vehicle. Scheduled times, live predictions, and reported GPS positions are labelled in the dashboard.

The TfGM schedules are licensed under the [Open Database Licence v1.0](https://opendatacommons.org/licenses/odbl/1-0/). Contains Transport for Greater Manchester data. Contains OS data © Crown copyright and database right 2025. Contains public sector information licensed under the Open Government Licence v3.0. © OpenStreetMap contributors. National Rail timetable data comes from Rail Delivery Group, National Rail Enquiries and the Department for Transport via GB transit; see [their source and licence information](https://planarnetwork.github.io/gb-transit/feeds/).
