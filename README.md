# ETA Tracker (Prototype v3)

A truck ETA & detention dispatch dashboard that updates itself using Samsara **Live Sharing links** (no API key needed).

> Runs on **port `3001`** (`http://localhost:3001`) by default so you can run it side-by-side without interfering with your original Desktop version on port `3000`.

## Start
Double-click **`Start ETA Tracker.bat`**. A black window opens; keep it open. The dashboard opens at http://localhost:3001.

## New in this Prototype
1. **1-Paste Trip Assignment (`Paste Trip` button)**:
   - Paste your full dispatch trip message (with `STOP 1`, `STOP 2`, `REF #`, `UNIT #`, `TRIP #`, `BROKER`, etc.).
   - Automatically matches **`UNIT #`** to your truck in **My Trucks**, uses **`REF #`** as **`Load#`**, cleans markdown/Google Maps addresses, and imports all Pickup and Delivery stops with their APPTs — no manual typing needed.
2. **Automatic "at shipper" / "at receiver" Detection (Geofence)**:
   - Every stop with a street address gets a **0.5 mile** GPS geofence (configurable with `GEOFENCE_MILES`).
   - When the truck enters the Pickup stop, status automatically updates to **`at shipper`** and logs **Arrived (IN)**; leaving (> 0.75 mi) logs **Departed (OUT)**.
   - When the truck enters the Delivery stop, status automatically updates to **`at receiver`**, sets **Miles: 0**, shows **Arrived** time, and logs **Arrived (IN)** / **Departed (OUT)**.
3. **Detention & Stop Times System**:
   - Tracks **Arrived (IN)**, **Departed (OUT)**, and live **Total Time on Site** for every Pickup and Delivery stop (auto-detected via GPS, plus manual **Mark Arrived / Mark Departed / Edit times** controls).
   - **Copy stop times** button in each truck drawer and in the **Detention & Times** tab.
   - **Export CSV** button in **Detention & Times** to open all active and completed stop times in Excel.
   - Completing a load archives all stop arrival/departure/total times into **Completed Loads** and **Detention & Times**.

## Daily workflow
| Page | What it's for |
|---|---|
| **Dispatch Board** | Today's loads, live GPS/ETA/Status, and **Paste Trip** |
| **Detention & Times** | Live & historical Pickup/Delivery IN, OUT, Total Time + CSV export |
| **My Trucks** | Permanent fleet: Truck #, driver, Samsara share link (valid ~1 year) |
| **Completed Loads** | History of completed loads with archived stop times |

## Team password
Set the `APP_PASSWORD` environment variable and everyone must sign in with that password. Sign-ins last 30 days, and `/logout` signs you out.

- **Changing `APP_PASSWORD` signs everyone out**, so change it when someone leaves the team.
- Use 12 or more characters; a few random words works well. Five wrong tries from one address locks that address out for 5 minutes.
- In the cloud image (`NODE_ENV=production`) the server **refuses to start without `APP_PASSWORD`**, so it can never go online unprotected by mistake.
- If `APP_PASSWORD` isn't set when started with the `.bat` file, there's no login, so only run it that way on your own PC.

## Deploy to the cloud (Render)
The app needs a long-running server, a headless Chromium and a persistent disk, so it ships as a Docker image (`Dockerfile`). Static hosts like Vercel and Netlify won't work.

**Cost:** about $7.25/month (the 512 MB web service plus a 1 GB disk at $0.25/GB). If the logs show Chromium running out of memory, lower `REFRESH_CONCURRENCY` to `1` or move to the `1c-2g` plan ($25/month).

1. Make the GitHub repo **private** (Settings → General → Danger Zone → Change visibility). Render can deploy private repos once you connect GitHub. Never commit `data/` or `.env`: they hold live share links and customer loads.
2. Sign up at https://render.com with **Sign in with GitHub**, and allow Render to see the `NewPro` repo.
3. Go to **New → Blueprint**, pick the repo, and give the Blueprint a name. `render.yaml` sets up the web service plus a 1 GB disk mounted at `/data`.
4. When asked for `APP_PASSWORD`, enter the team password. `SESSION_SECRET` is generated for you.
5. Click **Deploy Blueprint**, add a card when Render asks, and wait for the log to say `Login: ON`.
6. Open the `https://eta-tracker-xxxx.onrender.com` link, sign in, and add your trucks under **My Trucks**. The cloud copy starts empty; your local `data/` folder stays on your PC.
7. Share the link and the password with coworkers in a private message, never in the repo.

By default, every push to the main branch redeploys it; data on the disk is kept.

Any other Docker host works too:
```
docker build -t eta-tracker .
docker run -d -p 3001:3001 -v eta-data:/data -e APP_PASSWORD=yourpassword -e SESSION_SECRET=long-random-string eta-tracker
```

## Settings (environment variables)
| Variable | Default | Purpose |
|---|---|---|
| `APP_PASSWORD` | *(none)* | Team password; login is off if empty |
| `SESSION_SECRET` | random per start | Signs login cookies; set it so logins survive restarts |
| `REFRESH_CONCURRENCY` | `3` (`2` on Render) | Share links read at once; lower uses less memory |
| `DATA_DIR` | `./data` | Where trucks/history/geocache JSON is stored |
| `PORT` | `3001` | HTTP port |
| `REFRESH_MINUTES` | `2` | GPS refresh interval |
| `GEOFENCE_MILES` | `0.5` | Arrival geofence radius |
| `BROWSER_PATH` | auto | Path to Edge/Chrome/Chromium |

`data/` is git-ignored on purpose: it holds live Samsara share links and customer load data.
