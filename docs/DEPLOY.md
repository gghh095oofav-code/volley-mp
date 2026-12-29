# Deployment runbook

Two free accounts, no card at any point. If a form asks for a card, stop.

## 1. Put the code in a Git repo (Render deploys from a repo, not a zip)

```bash
cd volley-mp
git init -b main
git add .
git commit -m "Skyline Spike dedicated multiplayer server"
```

Create an empty **private or public** repo on GitHub (free, no card), then:

```bash
git remote add origin https://github.com/<user>/volley-mp.git
git push -u origin main
```

## 2. Render

1. Sign up at render.com with the same email; verify the address if asked.
2. Dashboard → **New → Blueprint** → connect GitHub → pick the repo.
   `render.yaml` already sets: free plan, Singapore, Docker runtime, `/health`
   check, and a generated `SERVER_SECRET`.
3. Apply. First build takes a few minutes.
4. Copy the service URL, e.g. `https://volley-mp.onrender.com`.

Check it:

```bash
curl https://<service>.onrender.com/health
# {"status":"ok", ...}
```

## 3. Point the client at it

In `client/net.js` (and the copy that goes into the APK):

```js
var DEFAULT_SERVER = (window.SS_SERVER || 'wss://<service>.onrender.com/ws');
```

Commit, push, redeploy. Then open `https://<service>.onrender.com/` on two phones to
confirm the room codes and the quality pill before touching the APK.

## 4. After deploy

- `/health` and `/metrics` for monitoring.
- Keep `SERVER_SECRET` as Render generated it. Regenerating it invalidates tokens and
  changes every friend code.
- The service sleeps after 15 idle minutes; the first connection then waits about a
  minute. That is expected on the free plan, not a bug.
- Deletes: to remove everything, delete the Render service. Nothing is stored anywhere
  else.
