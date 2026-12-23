# Bus Tracker

A bus dashboard for London and Greater Manchester with live departures, journey planning, and an interactive street map.

## Run locally

Use Node.js 22 or later. The server has no npm dependencies. Copy the example configuration once, then start the server.

```powershell
Copy-Item .env.example .env
node server.js
```

Open [the dashboard](http://localhost:3000/). Set `PORT` in `.env` if you need a different port. The server needs internet access to query the transport and place search providers. Keep API keys in the local `.env` file.

## Plan a journey

1. Select your country and city. The current coverage is London and Greater Manchester in the United Kingdom.
2. Choose a starting point from the search suggestions or select **Use my location**. Location sharing requires localhost or HTTPS and permission in your browser.
3. Choose a destination from search or the popular destinations below the input. London includes Hyde Park Winter Wonderland. Greater Manchester includes Etihad Stadium and the Science and Industry Museum.
4. Select **Find routes**. Journeys are ordered by earliest arrival. Select one to see the route, walking legs, transfers, and available fare estimate.

Choose a stop under **Nearby departures** to see live predictions and scheduled times. Departures and reported bus positions refresh every 30 seconds while the tab is visible. The street map shows your selected endpoints, bus markers when the feed reports positions, and your location when sharing is active.

## Data and configuration

- **London** uses the [TfL Unified API](https://api-portal.tfl.gov.uk/) for stop arrivals and journey planning. Set `TFL_APP_KEY` for registered API access.
- **Greater Manchester** uses [TransCAPI](https://www.transcapi.com/docs) for NaPTAN stops, Bus Open Data Service departures, and journey planning. Set `TRANSCAPI_API_KEY` to enable this city and GPS bus markers from reporting operators in either city.
- **Map and search** use Leaflet with OpenStreetMap street tiles and Photon. The public tile and Photon services are intended for low-volume use. Set `PHOTON_URL` to the origin of your own search instance for higher volume. Popular destinations are built in and available while place search is offline.
- **Fares** show an adult estimate when the provider supplies one or the journey qualifies for a known fare. Bee Bus Hopper estimates apply to services the provider identifies as Bee Network. Check [Bee Network fares](https://tfgm.com/tickets-and-passes/bus-tickets) and [TfL fares](https://tfl.gov.uk/how-to-pay/check-travel-costs/bus-and-tram-fares) for eligibility and ticket rules.
- **GPS coverage** depends on the feed. Manchester journey markers are matched by trip ID when supplied. London displays nearby reporting buses because the TfL journey response does not identify the specific vehicle. Scheduled times, live predictions, and reported GPS positions are labelled in the dashboard.
