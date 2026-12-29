# Auto update files

Two fixed paths on the same service, no build folders and no second host.

| What | URL |
| --- | --- |
| Manifest | `https://volley-mp.onrender.com/update/manifest.json` |
| APK | `https://volley-mp.onrender.com/update/skyline-spike.apk` |
| Manifest mirror (never sleeps) | `https://raw.githubusercontent.com/gghh095oofav-code/volley-mp/main/update/manifest.json` |

## Manifest fields

```json
{
  "versionCode": 59,
  "versionName": "5.9",
  "apkMd5": "09621e7aa82d0f0cc9040671daa56eca",
  "apkSize": 40000,
  "note": "3-2-1 countdown, coin toss, visible serve toss",
  "apkUrl": "https://volley-mp.onrender.com/update/skyline-spike.apk",
  "updatedAt": "2026-12-29T16:12:45.180Z",
  "published": true
}
```

- `versionCode` int, monotonic. The app updates when this is greater than its own.
- `versionName` string, what people see.
- `apkMd5` lowercase hex md5 of the exact bytes served at `apkUrl`.
- `apkSize` bytes of the same file.
- `note` one line shown in the update prompt.
- `apkUrl` absolute download URL.
- `updatedAt` ISO time of the file on disk, `null` when nothing is published.
- `published` `false` until a build is committed; the APK route then answers 404
  with `{"error":"no_build_published"}`.

The server recomputes `apkMd5` and `apkSize` from the file it actually serves, so a
stale manifest can never advertise the wrong hash.

## Publishing a build

```bash
node tools/publish-apk.mjs path/to/app.apk --versionCode 59 --versionName 5.9 \
     --note "3-2-1 countdown, coin toss, visible serve toss"
git add update/skyline-spike.apk update/manifest.json && git commit -m "APK 59" && git push
```

That replaces the single APK at the fixed path and rewrites the manifest. Old builds
are not kept in the tree; git history still holds them, so the repo does grow over
time. If that becomes a problem, the same two URLs can point at a GitHub release
asset instead, with no change on the app side.

## Waking

The free instance sleeps after 15 idle minutes. A request that arrives while it is
asleep is answered once it wakes, usually within a minute, so the first check after
a quiet spell is slow but does not fail. Give the manifest request a 90 second
timeout, and use the raw GitHub mirror above when even that is too slow, because
raw.githubusercontent.com never sleeps.
