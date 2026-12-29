# Rekker jeg ferga?

![Rekker jeg ferga? — kjøretid og margin, avgangsliste for 48 timer, og søk etter fergekaier i et område](docs/screenshot.png)

Sanntids ferge-kalkulator for Norge. Viser kjøretid til nærmeste fergekai og margin til neste avgang.

## Funksjoner

- **Nærmeste fergekaier** med kjøretid og margin til forrige/neste avgang, basert på GPS eller et egendefinert startpunkt.
- **Avgangsliste for neste 48 timer** (trykk på toppkortet): fra 2 timer tilbake til 48 timer frem, gruppert per dag og scrollet til neste avgang. **«Velg dato»** henter alle avganger for en valgt dag (kun i listen); ✕ på datobrikken går tilbake til 48-timersvisningen.
- **«Søk etter fergekaier her»**: dukker opp når kartet panores/zoomes bort fra der appen sist plasserte det. Viser alle bilfergekaier i synlig område (Entur `stopPlacesByBbox`), sortert etter avstand fra kartets midtpunkt — ikke bare de nærmeste. I denne modusen beregnes ruten **uten å ta en annen ferge først** (Google Routes `avoidFerries`, og gatewayen avviser ruter som likevel inneholder et FERRY-steg). Finnes ingen slik rute, vises «Fant ingen rute til … uten å ta en annen ferge først». «Vis nærmeste» går tilbake til vanlig modus. Søket krever at man er zoomet inn (maks ~2,5° × 5°).
- **Avstand:** valgt fergekai viser kjøreavstand fra ruten; øvrige viser avstand i luftlinje (merket «luftlinje»).
- Favoritter, valg av destinasjon når en kai har flere ruter, og navigasjon via Google Maps.

## Stack

- **Frontend:** SvelteKit + TypeScript, statisk bygget (`@sveltejs/adapter-static`), hostet på Cloudflare Pages (`/web-app`)
- **Backend:** Cloudflare Worker (`/gateway`) — proxyer Google Routes API, løser fergekai-koordinater via Places API (KV-cachet). `POST /drive-time` tar valgfritt `avoidFerries: true` og svarer da `404 { error: 'no_ferry_free_route' }` hvis kaien ikke kan nås uten ferge
- **Fergedata:** Entur Journey Planner GraphQL API
- **Kart:** Google Maps JavaScript API

## Lokal utvikling

Frontend (fra `/web-app`):
```bash
npm run dev
```

Worker lokalt (fra `/gateway`):
```bash
npx wrangler dev
```

Husk å bytte `BASE_URL` i `web-app/src/lib/services/driveTime.ts` til `http://localhost:8787` for lokal Worker-testing.

## Miljøer

| Branch | URL | Bruk |
|--------|-----|------|
| `main` | rekkerjegferga.pages.dev | Produksjon — ekte brukere |
| `dev`  | dev.rekkerjegferga.pages.dev | Utvikling — test her først |

**Arbeidsflyt:**
1. Jobb på `dev`-branchen
2. Bygg og deploy til dev: se kommandoer under
3. Test på `dev.rekkerjegferga.pages.dev`
4. Når klar for produksjon: `git checkout main && git merge dev && git push`
5. Bygg og deploy til prod: se kommandoer under

## Deploy

Dev (→ dev.rekkerjegferga.pages.dev), fra `/web-app`:
```bash
npm run build
npx wrangler pages deploy build --project-name rekkerjegferga --branch dev
```

Prod (→ rekkerjegferga.pages.dev), fra `/web-app`:
```bash
npm run build
npx wrangler pages deploy build --project-name rekkerjegferga --branch main
```

Worker-deploy (fra `/gateway`):
```bash
npx wrangler deploy
```

Wrangler må være logget inn på den **personlige** Cloudflare-kontoen som eier `gateway` og `rekkerjegferga` (ikke BatteryProof AS) — ellers feiler deploy med `Authentication error [code: 10000]`. Sjekk med `npx wrangler whoami`.

Secrets (settes én gang via Wrangler, lagres aldri i kode):
```bash
npx wrangler secret put GOOGLE_MAPS_API_KEY
```

## API-nøkler

- **Maps JS API-nøkkel** (frontend) — ligger i `web-app/src/app.html`, begrenset til `*.rekkerjegferga.no/*` og `*.rekkerjegferga.pages.dev/*` i Google Cloud Console
- **Routes/Places API-nøkkel** (backend) — separat nøkkel, lagret som Wrangler secret `GOOGLE_MAPS_API_KEY`. Ingen HTTP-referrer-begrensning (Worker-kall har ikke Referer-header — det ville blokkert alt), men API-begrenset til kun Routes API og Places API (New)

## Kjente/pågående problemer

- **Entur `nearest()` mangler enkelte fergekaier i nærhets-søket.** Eksempel: fra Skei (61.5392092, 6.4406246) returnerer Enturs `nearest`-spørring aldri "Hella ferjekai" (`NSR:StopPlace:58324`, ~38 km unna), verken med `filterByModes: [water]` eller helt ufiltrert — testet med en uttømmende, ikke-avkuttet radius på 45 km (431 treff, siste i 44 972 m) uten at Hella dukker opp. Stedet finnes og har korrekt data (bl.a. `localCarFerry`-kai) når det hentes direkte via `stopPlace(id: ...)`, så det er stedet selv som mangler i Enturs nærhetsindeks — ikke noe som kan løses med spørringsparametre på vår side. Appen viser i stedet "Dragsvik ferjekai" (~88 km unna), som ruten uansett må passere gjennom Hella-Dragsvik-fergen for å nå, og gir dermed helt feil kjøretid/margin. Bør meldes til Entur. Se `web-app/src/lib/services/ferry.ts` `nearbyStops()`. **Omvei:** områdesøket («Søk etter fergekaier her», `stopsInArea()`) bruker `stopPlacesByBbox` og finner Hella ferjekai.

## Historikk

Appen var opprinnelig skrevet i Flutter Web. Den koden finnes bevart på branchen `flutter-legacy`.
