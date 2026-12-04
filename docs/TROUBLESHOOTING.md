# Troubleshooting


**Last updated:** 2026-12-04

> WiFi names here are placeholders (`CampWiFi`, `HomeNet`, `VanHotspot`). Use the real profile names from the Pi.
> The hotspot profile name must match `HOTSPOT_CONNECTION` in `backend/app/services/network.py`.

Common issues and their fixes for the Van Control Panel system.

---

## BMS shows offline / "No data yet"

### Symptoms

- Battery card shows `○ offline` or `○ offline — no data yet`
- `/battery/` endpoint returns `connected: false`
- A healthy retry loop logs a `BMS: ... — retrying in 300s` WARNING every
  5 minutes. **Hours or days with no `BMS:` line at all means the task is
  frozen, not retrying** — see "Frozen task" below.

### Diagnose in 30 seconds

```bash
KEY=$(grep VAN_API_KEY ~/van-control-panel/backend/.env | cut -d= -f2)
curl -s -H "X-API-Key: $KEY" http://127.0.0.1:8000/battery/ | python3 -m json.tool
journalctl -u van-api --since '1 hour ago' --no-pager | grep 'BMS:'
bluetoothctl info <bms-mac> | grep -E 'Connected|RSSI'
```

| What you see | Meaning |
| --- | --- |
| `retry_in` is a number counting down from 300 | Normal: between attempts, the BMS is genuinely unreachable. Check lockout below |
| `retry_in: null`, not released, and no `BMS:` lines for hours | **Frozen task.** Restart `van-api` |
| `BMS watchdog: ... cancelling it and starting a fresh one` in the journal | The watchdog caught a frozen task and replaced it. Nothing to do, but note when |
| `bluetoothctl info` shows a strong RSSI (about -40 to -60) and `Connected: no` | The BMS is fine and advertising. The problem is on the Pi side |
| No `bluetoothctl` entry or no RSSI | The BMS is not advertising — real lockout or no power. Physical power cycle below |

Grep for `BMS:`, not `battery`: the 5-second `GET /battery/` access-log lines
match `battery` and bury everything else.

### Cause

The Power Queen BMS firmware has a lockout mechanism. If too many rapid BLE connection attempts are made in a short period, the BMS enters a state where it advertises normally but rejects (or ignores) all incoming connections. This is most commonly triggered by repeated `van-api` restarts during development.

**Observed variant, 2026-09-04: a single hung connection attempt, not a
lockout.** `/battery/` sat at `connected: false, last_seen: null` for ~9
hours straight after a routine `van-api` restart — not the rapid-retry
pattern above, just one connection attempt that never completed, never
raised, and never hit the 300s retry path at all (confirmed via
`mppt`/`ecoflow` staying connected the whole time — this wasn't an
adapter-wide problem). **Fix was the same either way: `sudo systemctl
restart van-api`** cleared it and the BMS reconnected within about a minute.
No BMS log line appeared before or after the fix — this was first read as
"battery_ble's logging never reaches journald", which turned out to be only
half right; see "Logging, corrected" below.

**Frozen task, 2026-10-05 to 2026-10-13 — the same failure, 8 days.** The BMS
dropped at 6:31 PM, one reconnect attempt failed fast with
`org.bluez.Error.InProgress`, and the *next* attempt (due about 6:41 PM)
never logged or returned. The task was frozen inside a BLE await that had no
timeout, so it never reached its retry sleep again. Pressing **Release /
Reconnect did nothing**, because those only set flags the frozen task never
reads. The BMS itself was fine throughout (advertising at -43 dBm, not
connected to anything). `sudo systemctl restart van-api` brought it straight
back, to **19% SOC — the house battery had drained from 99% unseen during the
blind window.** `bluetoothctl remove <mac>` plus Reconnect does *not* help for
the same reason.

**Fixed 2026-10-13.** Two layers, both in `backend/app/services/`:

1. `battery_ble.py` puts a hard timeout on every BLE call that used to be able
   to wait forever (`start_notify`, `write_gatt_char`, `stop_notify`, the
   connect itself, and `disconnect`).
2. `ble_orchestrator.py` runs the BMS task under a watchdog. The task
   publishes a deadline for its next milestone; if it blows past it (worst
   case for the phase it is in, plus 60s of grace) the watchdog logs
   `BMS watchdog: service made no progress past its deadline` at ERROR,
   cancels the task, waits 30s (so a restart can't become a retry storm
   against a BMS that locks up on rapid reconnects), and starts a fresh one.
   A *crashed* task is restarted the same way. A deliberately **released**
   service is exempt, since it legitimately waits on the Reconnect request
   for as long as it takes.

If an unbounded await is ever found elsewhere, the watchdog still catches it.
A manual `restart van-api` should now be rarely needed.

**Logging, corrected.** The 2026-09-04 note here said `battery_ble.py`'s
logging never reaches journald. That was only half right: WARNING and above
always did (that is how the Oct 5 timeline could be reconstructed), but INFO
lines were silently dropped, so a *healthy* BMS logged nothing and looked
identical to a dead one. As of 2026-10-13 the `app.*` loggers emit INFO, so
`BMS: connected`, `BMS: paused`, `BMS: reconnect requested` and watchdog
events are visible. Per-reading lines (every 30s) are deliberately DEBUG: the
journal is persistent on the SD card.

**Observed variant, 2026-08-27: not advertising at all, not just refusing
connections.** After an unusually heavy stretch of development — many
`van-api` restarts across deploys, manual syncs, and WiFi switching in one
long session — the BMS went offline with `BMS: Device ... was not found`,
not the usual "found but rejected." Confirmed via direct `bluetoothctl`
scans (12s and 25s, both zero packets) that it had stopped broadcasting
entirely, not just declining connections. Plausible, not proven: the
correlation with heavy restart activity matches the documented mechanism
closely enough to be worth recording, but this wasn't a controlled test —
treat it as a likely more-severe form of the same lockout rather than a
confirmed separate cause. Same fix applies (physical power cycle below).

### Fix — Physical power cycle (most reliable)

**Important:** The Pi is powered by the EcoFlow, not the house battery, so flipping the house disconnect does not cut the Pi's power. Shutting it down first is still the cleaner option, since the BMS reconnect logic restarts with it (and see the 120s Restart API cooldown).

**Step 1 — Shut down the Pi:**

```bash
ssh todd@van-pi.local 'sudo shutdown now'
# Wait ~15 seconds for full shutdown
```

Or if on Tailscale:

```bash
ssh todd@van-pi 'sudo shutdown now'
```

**Step 2 — Flip the Nilight 50A house main disconnect OFF**
Wait 30 seconds. This cuts power to the BMS, clearing its connection state table.

**Step 3 — Flip the disconnect back ON**
If you shut the Pi down, power it back on from the EcoFlow (it does not boot by itself from the house battery). `van-api` and `van-frontend` start via systemd. BMS connects within ~35 seconds (5s startup delay + connection time).

No further action needed.

### Fix — Power Queen app (sometimes works)

If you don't want to power cycle, open the Power Queen app on your phone, let it connect and show full data (SOC, all cells), hold for ~10 seconds, then close it. This can reset the BMS BLE state. Success is not guaranteed if the lockout is severe.

### Prevention

- Do not restart `van-api` repeatedly in quick succession
- In normal operation the persistent connection holds for days
- The 5-minute reconnect cooldown (`RECONNECT_IN = 300` in `battery_ble.py`) prevents hammering
- The watchdog (above) waits 30s before replacing a frozen task, for the same reason
- A long, heavy development session (many deploys, manual syncs, WiFi
  switching) adds up to exactly this pattern even when no single restart
  seems excessive. If the BMS goes quiet partway through a long session,
  it's worth suspecting cumulative restart load before anything else.

---

## BMS connects but Power Queen app can't

### Cause

The Pi holds a persistent BLE connection. Only one device can connect at a time.

### Fix

Tap the round gear button in the header to open the **System** drawer, then **Release BMS** (no confirm step). The Pi drops its connection and the Power Queen app can connect. When done, tap **Reconnect BMS** in the same drawer, or **Reconnect to the battery** on the Battery card, to resume monitoring.

Alternatively via SSH:

```bash
curl -X POST http://localhost:8000/battery/release
# ... use Power Queen app ...
curl -X POST http://localhost:8000/battery/connect
```

---

## Dashboard not loading / all requests pending

### Cause

Usually a name resolution problem on the Mac: `van-pi.local` times out on some setups before falling back to mDNS, adding ~5 seconds per request. If instead the browser shows `504` or cancelled requests while `van-api` says active, see the event-loop-freeze entry above.

> **Distinguishing from the WiFi-signal issue below:** DNS timeout adds a consistent ~5s delay per request, everything else is fast. WiFi signal issues make _everything_ crawl, including SSH sessions, not just the browser.

### Fix

Find the Pi's current IP and try a direct connection:

```bash
ping van-pi.local    # get the IP
```

If mDNS resolution itself is failing, see the "mDNS: van-pi.local does not
resolve" section below.

**Do not pin `van-pi.local` in `/etc/hosts`.** The Pi's IP changes between
Starlink (192.168.4.x) and HomeNet (192.168.1.x). A stale entry silently breaks
SSH and the dev proxy.

---

## Dashboard slow to load / page hangs but Pi is reachable

### Symptoms

- `van-pi.local` eventually loads but takes 30-60+ seconds
- SSH sessions feel laggy too, not just the browser
- `top` / `free -h` on the Pi show normal CPU and memory (rules out the Pi itself)
- Network tab in dev tools shows requests "Pending" for a long time or very slow transfer times on small files (e.g. a 14KB CSS file taking 30+ seconds)

### Cause

Weak or congested WiFi link between the Pi and the router, not an app or auth issue. Check the radio stats:

```bash
ssh todd@van-pi.local
iwconfig wlan1
```

Look at:

- **Tx excessive retries** — climbing into the hundreds means the link is struggling
- **Signal level** — below about -65 dBm is marginal
- **Bit Rate** — the radio falls back to a low rate (e.g. 13-14 Mb/s) when the link is unstable

_(wlan1 is the uplink client radio — the USB dongle. wlan0 runs the VanHotspot
AP and won't show client signal stats.)_

### Fix

**Switch to 5GHz if the router supports it.** 2.4GHz is more congested and shorter-range-tolerant but noisier. Reconnecting the Pi to a 5GHz SSID (same network, different band) has resolved this outright — retries dropped from 300+ to 0 and bit rate roughly doubled.

If power management is on, turn it off too (can cause latency spikes independent of signal strength):

```bash
sudo iwconfig wlan1 power off
```

Note: this resets on reboot/reconnect unless made persistent (see below).

**This is already fixed persistently, per-connection** — no dispatcher
needed. `CLAUDE.md`'s Networking section has the applied-and-verified fix:

```bash
sudo nmcli connection modify starlink-wlan1 802-11-wireless.powersave 2
sudo nmcli connection modify homenet-wlan1 802-11-wireless.powersave 2
```

(`2` is the enum for disabled — note the dot in `802-11-wireless.powersave`,
not a hyphen.) If you're seeing `Power Management:on` again despite this,
check whether the profile you're actually on has this set — a network
connected on the road via the dashboard's WiFi scan (a hostel, a coffee
shop) won't have it unless applied separately.

**If neither helps**, consider a USB WiFi adapter with an external antenna. The Pi's onboard WiFi chip is known to be mediocre in marginal signal conditions.

### Quick way to isolate WiFi vs. everything else

Temporarily connect the Pi via Ethernet. If the dashboard loads fast and clean over Ethernet, the problem is confirmed to be WiFi, not the app, auth, or database.

---

## Everything times out (504 / "Failed to fetch van data") but `van-api` says active

### Symptoms

- Dashboard shows "Failed to fetch van data" and empty cards; the browser network tab
  is all `504` (after exactly 10s, nginx giving up) or cancelled (after 20s)
- `systemctl is-active van-api` says `active`, the Pi is idle (load ~0), and the
  journal has gone **silent**: even the usual repeating warnings stop
- The Restart API button does nothing, because it is served by the thing that is frozen

### Diagnose

```bash
KEY=$(grep VAN_API_KEY ~/van-control-panel/backend/.env | cut -d= -f2)
curl -s -m 8 -o /dev/null -w "%{http_code} %{time_total}s\n" -H "X-API-Key: $KEY" http://127.0.0.1:8000/health
ss -ltn "( sport = :8000 )"            # Recv-Q in the hundreds+ = connections queued, never accepted
journalctl -u van-api -n 1 --no-pager   # when did it last log anything?
```

`/health` timing out while uvicorn is listening with a growing `Recv-Q` means the
**event loop is frozen**, not slow. To see where, in a throwaway venv (does not touch
the app's):

```bash
python3 -m venv /tmp/pyspy && /tmp/pyspy/bin/pip install -q py-spy
sudo /tmp/pyspy/bin/py-spy dump --pid $(pgrep -f "uvicorn app.main" | head -1)
ps -o pid,stat,etime,cmd --ppid $(pgrep -f "uvicorn app.main" | head -1)   # a stuck child?
```

### Cause (2026-10-19)

The main thread was inside `asyncio.create_subprocess_exec` (from `network.py`'s hotspot
poll, which the dashboard hits every 5s), blocked in a synchronous pipe read. A subprocess
spawn forks a copy of the process, and the parent waits for the child to `exec`. The child
never did: it was a copy of van-api that had grown **6 extra threads** (a plain fork child
has one), consistent with gRPC's post-fork handlers (the Starlink client) deadlocking. The
journal had been full of gRPC's own warning, "Other threads are currently calling into gRPC,
skipping fork() handlers", about 8 times a minute. The frozen loop cannot act on SIGTERM,
so even `systemctl restart` hung until systemd's 90s kill timer.

### Fix now

```bash
sudo systemctl kill --signal=SIGKILL van-api    # systemd then restarts it (Restart=on-failure)
```

### Prevention (all three layers are in code, none needs a unit-file change)

1. `main.py` sets `GRPC_ENABLE_FORK_SUPPORT=0` before gRPC is imported. Nothing here needs
   gRPC to survive a fork; every child immediately `exec`s something else. **Not proven by
   reproduction** (two stress tests, ~117,000 spawns, never froze), so check the result:
   after deploy those `fork_posix` warnings should be gone from the journal.
2. `network.get_hotspot()` is cached for 10s. It spawned up to two `nmcli` processes on every
   5s poll and was the main source of forks.
3. `services/loop_watchdog.py` runs on a plain thread, which keeps working when the loop
   does not. If the loop has not run for 60s it writes **every thread's stack to the
   journal** and exits non-zero, and `Restart=on-failure` restarts the service within
   seconds. Look for `CRITICAL loop_watchdog:` in the journal: it means a freeze happened,
   the stack dump below it names the line, and that is worth investigating even though
   the service recovered itself.

---

## A switch flickers, a button takes seconds to register, or cards update late

### Symptoms

- Click a Shelly: it shows ON, flips back to OFF a couple of seconds later, then
  returns to ON by itself
- Release BMS takes several seconds to show "Reconnect BMS", or shows it and then
  reverts before settling
- Cards fill in all at once a few seconds after load instead of immediately

### Cause (frontend, fixed 2026-10-19)

The dashboard re-reads every endpoint every 5s, and a read can be slow. A click
that landed while a read was in flight was overwritten by that read's older
answer; and the store only updated after the *slowest* endpoint finished, so the
whole dashboard moved at its pace. Measured on the Pi: Release BMS only stuck at
+7.7s, and the battery card (endpoint answers in 3ms) appeared at 3.15s. Now each
endpoint is polled independently, a poll that started before your click is
dropped, and clicks update instantly (rolled back with an error toast if the Pi
refuses). See CLAUDE.md, `store/van.ts`.

### Cause (backend, the remaining slowness)

`GET /shelly/` is slow whenever a Shelly is **unreachable**: each unreachable
unit costs a 3s HTTP timeout (`httpx`, `timeout=3.0` in `shelly.py`) on every poll.
Name resolution is not the cost: the Shelly names are pinned in `/etc/hosts` and
resolve instantly (measured 2026-10-19). Everything else the dashboard polls
answers in ~3ms.

```bash
KEY=$(grep VAN_API_KEY ~/van-control-panel/backend/.env | cut -d= -f2)
for ep in /shelly/ /shelly/usb /shelly/garage /shelly/ps-input-1 /shelly/ps-input-2 /battery/ /system/; do
  printf "%-22s %ss\n" "$ep" "$(curl -s -o /dev/null -w '%{time_total}' -H "X-API-Key: $KEY" http://127.0.0.1:8000$ep)"
done
curl -s -H "X-API-Key: $KEY" http://127.0.0.1:8000/shelly/ | python3 -m json.tool | grep -E 'label|reachable'
```

A unit with `"reachable": false` and a ~3s single-unit time is the cause. Reachable
units answer in ~0.06s. Fix the unit (power, WiFi, hostname), or until the backend
stops re-probing dead units, expect the Shelly card to take that long to appear. As of
2026-10-19 PS Input 1 and PS Input 2 are the two dead ones. Because each card polls
independently, only the Shelly card waits.

---

## Frontend shows "ENOENT: no such file or directory ... dist/index.html"

### Cause

`van-frontend.service` is running but the built frontend (`frontend/dist/`) is missing or empty. Seen once after an unexpected full Pi reboot (not just a service restart) triggered by an unrelated `systemctl restart van-frontend` call — root cause of _why_ the whole box rebooted wasn't confirmed, worth watching if it recurs.

### Fix

```bash
ssh todd@van-pi.local
ls -la /home/todd/van-control-panel/frontend/dist   # confirm it's actually missing/empty
cd /home/todd/van-control-panel/frontend
npm install
npm run build
sudo systemctl restart van-frontend
sudo systemctl status van-frontend
```

### Note

If you see `uptime` showing only a few minutes right after this error, the Pi rebooted rather than the service just restarting. A plain `systemctl restart` on `van-frontend` should not reboot the whole machine — if this happens again, check `journalctl -b -1 -n 50` (previous boot's last log lines) to try to catch the trigger, and rule out a power dip on the Pi's 12V feed around the same time.

---

## Dashboard shows a load with nothing obvious running

### First: it's probably real

The watts figure on the Battery card is measured, not estimated.
`BatteryCard.tsx` computes it as `Math.abs(battery.current * battery.voltage)`
straight from BMS telemetry. It does not come from `system.py`.

Check what's actually on before assuming a bug:

```bash
ssh todd@van-pi.local
curl -s localhost:8000/battery/ | python3 -m json.tool | grep -E "current|voltage|soc"
curl -s localhost:8000/shelly/ | python3 -m json.tool | grep -E "label|on"
```

A Shelly circuit left on is the usual answer. 45W at 13.5V is ~3.3A, well
within range for the Garage circuit. If `current` is near `0.0` there is
genuinely no draw and the card will show ~0W.

_(Aug 2026: this was investigated as a suspected phantom-load bug. It wasn't.
The Garage Shelly was on. See CLAUDE.md "system.py load estimation" for the
full correction.)_

### What is actually unreliable

`system.py`'s `loads` breakdown, which the frontend does not currently display.
Two earlier bugs here (Starlink/Fridge always claimed; `load_watts` clamped to
0 during shore charging) were fixed 2026-09-01. What remains:

- The `loads` list includes `USB Outlets 20W` **whether or not that relay is
  on** — a deliberate tradeoff, since the live Shelly check made `/system/`
  take ~5 seconds. So seeing it there with everything off is expected, not a
  bug in the data.
- `load_watts` is `None` while a non-solar source is charging, and falls back
  to a flat estimate (`load_is_estimate: true`) when the BMS is offline.

Details in CLAUDE.md "system.py load estimation". Neither affects anything you
can see on the dashboard today.

---

## van-api not responding after deploy

### Cause

The GitHub Actions deploy workflow restarts `van-api`. The BMS service has a 5-second startup delay and a 5-minute reconnect cooldown, so the battery card shows offline for up to 5 minutes after every deploy. This is expected.

### Check status

```bash
ssh todd@van-pi.local 'sudo systemctl status van-api --no-pager'
ssh todd@van-pi.local 'sudo journalctl -u van-api --no-pager -n 20'
```

---

## Frontend deploy failed (CI/CD)

### Common causes and fixes

**`npm ci` fails — lock file out of sync:**
Run locally and commit:

```bash
cd frontend && npm install
git add package-lock.json
git commit -m "fix: sync package-lock.json"
git push
```

**Health check fails — service didn't start in time:**
The health check sleeps 5 seconds then pings `:8000/health`. If the Pi is under load it may need more time. Check `deploy-backend.yml` and increase the sleep if needed.

**`git reset --hard` fails:**
SSH in and check:

```bash
ssh todd@van-pi.local 'cd ~/van-control-panel && git status'
```

---

## Camera capture times out ("capture timed out")

### Symptoms

- `/photos/capture` or `/photos/latest` hangs for the full timeout, then
  returns `{"detail": "capture timed out"}`
- A direct `ffmpeg` call against `/dev/video0` also hangs, even fresh from
  the command line
- `v4l2-ctl --list-devices` still lists the camera fine — enumeration works,
  only actual streaming hangs

### Two separate causes, check both

**1. Orphaned `ffmpeg` process holding the device.** A capture started over
SSH without a proper TTY can outlive the SSH session that started it,
leaving it running and holding `/dev/video0` open exclusively. Every
subsequent capture then blocks waiting for a device that's already open.

```bash
ssh todd@van-pi.local
ps aux | grep ffmpeg | grep -v grep
sudo kill -9 <pid>
```

**2. The camera itself wedged at the streaming level.** If killing any
orphaned process doesn't fix it — confirmed by device enumeration succeeding
while a fresh, isolated `ffmpeg` capture still hangs — this looks like the
same class of issue as the earlier USB fuse-trip incident: the camera's
internal streaming state is stuck in a way a software-side reset doesn't
clear. **Needs a physical USB unplug/replug.** Not something to keep
debugging remotely; move to the fix once cause 1 is ruled out.

### Prevention

Avoid backgrounding a raw `ffmpeg &` call over SSH without `nohup`/`disown` or
running it through a process manager — that's specifically what orphans it
when the session ends.

---

## Camera photos too dark, too soft, or a setting "was not applied"

### Symptoms

- Photos are nearly black, washed out, or soft, even though the capture itself
  succeeds
- `journalctl -u van-api | grep "was not applied"` shows
  `camera: <control>=<value> was not applied (...)`

### Cause

`CAMERA_TUNING` in `camera.py` holds raw UVC control values, and **their
meaning depends on the camera**. The same number can be the darkest setting on
one model and neutral on another. This happened on 2026-10-19: values tuned for
the old cheap camera (`brightness=0`) were left in place after the swap to a
Logitech C922, where 0 is the *minimum* (default 128), and the photos came out
nearly black. At the same time `auto_exposure=0` was rejected on every capture
(the C922 only accepts 1 or 3) and nothing said so, because stderr was being
thrown away.

### Check

```bash
# Real ranges, defaults and menu options for THIS camera
v4l2-ctl -d /dev/video0 --list-ctrls-menus
# Rejected settings are now logged once per process
journalctl -u van-api --since today --no-pager | grep "was not applied"
# What the camera is actually set to right now
v4l2-ctl -d /dev/video0 --get-ctrl brightness,auto_exposure,backlight_compensation,focus_absolute,focus_automatic_continuous
```

### Fix

Compare each `CAMERA_TUNING` value against the `min`/`max`/`default` above and
the menu options, then test a change by hand before editing code. Set one
control, capture one frame, look at it:

```bash
v4l2-ctl -d /dev/video0 -c brightness=128
v4l2-ctl -d /dev/video0 --set-fmt-video=width=1280,height=720,pixelformat=MJPG \
  --stream-mmap --stream-count=1 --stream-to=/tmp/test.jpg
```

### Limit of the warning

It catches a setting the camera *rejects* (unknown control, invalid menu
value — exit code non-zero). It cannot catch a value the driver silently
*clamps* (`brightness=999` returns success) or a valid value that is simply
wrong for the scene (`brightness=0`). Those only show up by looking at a photo.

---

## Camera disabled 2026-08-31 — `ffmpeg` missing, and installing it OOM-crashed the Pi

### What happened

`ffmpeg` (assumed installed per the section above) turned out to be missing
from the Pi entirely — likely lost in an OS reimage, since this Pi is
running a fresh Debian trixie. `/photos/latest` was returning `Internal
Server Error` with `FileNotFoundError: [Errno 2] No such file or directory`
from `asyncio.create_subprocess_exec("ffmpeg", ...)`.

`apt-get install ffmpeg` pulls in a large dependency chain (mesa, gtk3,
vulkan, libflite, etc.) — on this Pi's 1GB RAM, the install's `dpkg`/`apt`
process grew to ~40-50% of total RAM and the Pi **rebooted unplanned, twice,
both times mid-install.** No persistent journal to confirm OOM-killer
directly, but the timing (both reboots landed exactly while `apt` was at
peak RSS) is as close to confirmed as it gets without one. Not worth a third
try under the same memory pressure.

### Fix: v4l2-ctl instead of ffmpeg

`v4l2-ctl` (part of `v4l-utils`) was already installed and in use for camera
tuning (`_apply_tuning` in `camera.py`) — no install needed at all. Most UVC
webcams (including this one) do their own onboard MJPEG encoding, so asking
for that format and writing one stream frame straight to disk is already a
complete, valid JPEG file:

```bash
v4l2-ctl -d /dev/videoN \
  --set-fmt-video=width=1280,height=720,pixelformat=MJPG \
  --stream-mmap --stream-count=1 --stream-to=out.jpg
```

`camera.py`'s `_capture()` now shells out to this instead of `ffmpeg`. Zero
new packages, zero OOM risk.

### Was unresolved as of 2026-08-31 — resolved since

_Resolved: the camera re-enumerated, `v4l2-ctl` capture works, and the Cameras
card was re-enabled on 2026-09-04. That cheap camera later froze repeatedly on
one identical frame and was replaced with a Logitech C922 by 2026-10-19. The
original note follows as history._


The physical USB camera (`lsusb` showed `32e4:9520 HD Camera Manufacturer HD
USB Camera`, not the Logitech C270 the older hardware docs assume) **dropped
off the USB bus entirely** after the reboots — `lsusb` no longer lists it,
`v4l2-ctl --list-devices` no longer shows it. Needs a physical check
(reseat the USB connector) before the `v4l2-ctl` fix above can be verified
end-to-end. The `Cameras` card is commented out in `Dashboard.tsx` until
that's confirmed working — re-enable by uncommenting the two lines flagged
`disabled 2026-08-31` once a capture succeeds via `curl
http://localhost:8000/photos/latest`.

Also note `camera.py`'s `DEVICE_MAP` hardcodes `/dev/video0`/`/dev/video2` —
confirmed fragile: this camera's node numbers actually shifted (`/dev/video0`
→ `/dev/video14`) across the reboots above. Worth resolving to the camera by
USB path or a udev-assigned persistent name (see `HARDWARE.md`'s
`99-van-cam.rules` — also not actually installed on this Pi, `cat` came back
`No such file or directory`) rather than a fixed device number, next time
someone's in here.

---

## Every `/api/*` call returns `{"detail":"unauthorized"}` after setting `VAN_API_KEY`

### Symptoms

- Dashboard shows every card as "no data"/offline simultaneously
- Backend logs: `rejected GET /battery/ from <some public/Tailscale IP>` for
  every request, including ones from a legitimately logged-in browser
- `curl http://localhost:8000/battery/` from the Pi itself works fine

### Cause

`uvicorn` trusts `X-Forwarded-For` from `127.0.0.1` **by default**, with no
`--proxy-headers` flag needed to turn it on. nginx sets that header to the
real client IP, and Express's proxy forwards it along unchanged. uvicorn
then rewrites `request.client.host` to that original browser IP instead of
the true TCP peer (Express, connecting over loopback) — which is exactly
what `main.py`'s `require_api_key` middleware checks against `LOCAL_HOSTS`
to decide "this came through the trusted Express proxy, no API key needed."
With the rewrite happening, that check fails for every single proxied
request, once `VAN_API_KEY` is non-empty (it fails open when empty, so this
was invisible the whole time `VAN_API_KEY` happened to be unset).

Confirmed live 2026-08-31: `VAN_API_KEY` was missing from this Pi's `.env`
(likely lost in the same reimage that lost `ffmpeg` and the camera udev
rule). Restoring it from the Mac's local `.env` immediately broke every
`/api/*` call for exactly this reason.

### Fix

Add `--no-proxy-headers` to the `van-api.service` `ExecStart` line (see
`SETUP.md` \u00a78) and restart:

```bash
sudo sed -i 's/--port 8000$/--port 8000 --no-proxy-headers/' /etc/systemd/system/van-api.service
sudo systemctl daemon-reload
sudo systemctl restart van-api
```

Verify with a spoofed header — should succeed once fixed, since uvicorn no
longer trusts it:

```bash
curl -s -H "X-Forwarded-For: 1.2.3.4" http://localhost:8000/mppt/
```

---

## Fridge card shows offline / no data, ESP32 seems fine otherwise

### Symptoms

- `FridgeCard` shows "Offline" or a dimmed last-known reading
- ESP32's own JSON API (`http://dometic-bridge.local/sensor/...`) also
  returns null/empty
- Nothing about the ESP32 or fridge itself has changed

### Cause (historical, fixed 2026-08-31)

Used to be a network split: the Pi and the ESP32 had to be on the _same_ WAN
network (Starlink or HomeNet) for mDNS resolution (`dometic-bridge.local`) to
work, and the Pi's `prefer-starlink` dispatcher could switch `wlan1` out from
under the ESP32 at any time.

**Fixed by moving the ESP32 to `VanHotspot`** (`wlan0`, the Pi's own
always-on hotspot AP, 10.42.0.1) as its primary network, same as the
Shellys. The ESP32 is now reachable any time the Pi is powered on,
independent of which WAN uplink `wlan1` is using — no more drift, no reboot
watchdog needed. If this still happens, it's no longer a WAN-network split;
check instead whether the ESP32 actually associated with VanHotspot.

### Check

```bash
ssh todd@van-pi.local
ip -4 addr show wlan0 | grep inet      # should show 10.42.0.1 (VanHotspot AP)
getent hosts dometic-bridge.local      # can the Pi resolve the ESP32?
```

Also check the ESP32's own serial/web log for which SSID it associated with
— if it's on Starlink instead of VanHotspot, VanHotspot may have been out of
range or its password in `secrets.yaml` may be stale.

---

## All BLE devices offline at once (BMS, Victron, EcoFlow)

### Symptoms

- `/battery/`, `/mppt/`, `/ecoflow/` all return zeros with `connected: false`
- `van-api` is running fine, no errors in the journal
- Happens immediately after a fresh OS install

### Cause

Bluetooth is **soft-blocked by rfkill** by default on a fresh Raspberry Pi OS
Lite install. `bluetoothctl show` reports `Powered: no` and
`PowerState: off-blocked`. Nothing BLE-related can work regardless of the
services running correctly — they have no radio to talk to.

One root cause explains all three devices at once. If only _one_ BLE device is
offline, this is not it.

### Fix

```bash
sudo rfkill unblock bluetooth
sudo systemctl restart bluetooth
bluetoothctl show | grep -E "Powered|PowerState"   # want: Powered: yes
sudo systemctl restart van-api
```

Confirmed 2026-08-28. Now handled automatically by `scripts/pi-setup.sh`; this
entry is for diagnosing an install that predates it or was done by hand.

### Note on the BMS specifically

After unblocking, the BMS may still show `connected: false` with a
`retry_in` countdown. That is the normal 5-minute `RECONNECT_IN` cooldown, not
a failure. Confirm it is genuinely advertising rather than restarting anything:

```bash
(echo "scan on"; sleep 20; echo "scan off"; echo "exit") | bluetoothctl \
  | grep -i "<bms-mac>"
```

If it appears, wait the cooldown out. Restarting `van-api` repeatedly to force
a retry is the documented cause of BMS lockout — the cooldown exists precisely
to prevent that.

---

## Tailscale hostname is van-pi-2, not van-pi

> **Resolved 2026-10-19:** the Pi is `van-pi` again (its Tailscale IP). This entry stays because every fresh OS install will recreate the problem.

### Symptoms

- `van-pi.<tailnet>.ts.net` does not resolve
- `tailscale status` shows `van-pi-2` as the active node, with `van-pi` and
  `van-pi-1` listed as offline

### Cause

Every fresh OS install registers a **new** Tailscale node. The old ones keep
the good hostname, so the new install gets suffixed. Rebuilding twice in one
day produced `van-pi`, `van-pi-1`, and `van-pi-2`.

Same collision-avoidance behaviour as mDNS, at a different layer.

### Fix

Delete the stale offline machines at
[login.tailscale.com/admin/machines](https://login.tailscale.com/admin/machines),
then rename or re-register the current one. The CLI cannot delete nodes — this
is admin-console only.

Until then, use the suffixed name or the numeric IP. Note the address is
**`http://`, not `https://`** — nothing in this stack listens on 443 and no
TLS cert is configured. Tailscale can provision one via Funnel, but that is
separate setup that has not been done.

---

## van-pi.local doesn't resolve when connected to VanHotspot

### Symptoms

- `http://van-pi.local` fails to load on a phone or laptop connected to VanHotspot
- The Pi is reachable by its IP (`10.42.0.1`) but not by hostname

### Cause

NM's hotspot runs dnsmasq for DHCP and DNS on VanHotspot clients. dnsmasq
treats `.local` as a special mDNS domain and returns NXDOMAIN even with an
explicit `address=` directive — it never looks up `.local` names in its own
address table. The fix requires a static conf file in `conf-dir` that loads at
dnsmasq startup.

This is a different path from Avahi mDNS — dnsmasq on the hotspot serves DNS
via DHCP, so clients never send an mDNS multicast. Avahi works fine from other
LANs; this is hotspot-only.

### Fix

Create the conf file on the Pi:

```bash
sudo tee /etc/NetworkManager/dnsmasq-shared.d/van-pi.conf > /dev/null <<'EOF'
address=/van-pi.local/10.42.0.1
EOF
```

Restart the hotspot to force a dnsmasq restart (SIGHUP only clears the cache;
conf-dir files are only read at startup):

```bash
sudo nmcli connection down VanHotspot && sudo nmcli connection up VanHotspot
```

This is persistent — the file survives reboots and the hotspot loads it every time.

---

## mDNS: van-pi.local does not resolve

### Symptoms

- `ping van-pi.local` → "cannot resolve"
- The Pi is definitely up and reachable by IP

### Cause

Avahi renamed itself to avoid a collision. Check what it actually claimed:

```bash
sudo systemctl status avahi-daemon --no-pager | grep "running \["
```

If it shows `running [van-pi-2.local]`, a stale advertisement from a previous
install is still being defended somewhere on the network.

### Fix

```bash
sudo systemctl restart avahi-daemon
sudo systemctl status avahi-daemon --no-pager | grep "running \["   # want van-pi.local
```

Confirmed 2026-08-28: a single restart reclaimed the correct name.

**Before assuming mDNS is broken, rule out packet loss.** Heavy WiFi loss looks
identical from the application layer. `dscacheutil -q host -a name van-pi.local`
on the Mac will return the correct IP even while everything feels broken — see
CLAUDE.md → Networking → Signal quality.

---

## van-pi.local resolves but the browser hangs (IPv6 first)

### Symptoms

- `van-pi.local` works on Tailscale but is flaky on HomeNet — "sometimes loads,
  sometimes doesn't"
- `ping van-pi.local` is fast and clean (it uses IPv4)
- But the browser hangs or takes many seconds before loading

### Cause

Avahi was advertising **both** an IPv4 and an IPv6 (`fd87:...` ULA) address for
`van-pi.local`, returning the IPv6 record first. Browsers prefer IPv6 when
offered, and the IPv6 path across these subnets was badly degraded — measured
2026-08-30 at **738ms latency and 33% loss over IPv6 versus 6ms clean over
IPv4** to the same Pi. `ping` looked fine because it used IPv4; the browser
tried IPv6 first and stalled. This is the real "sometimes works" cause, not
the collision case above.

### Fix

Stop Avahi advertising IPv6 over mDNS — nothing in this stack needs it, and
Tailscale has its own separate addressing:

```bash
sudo sed -i 's/^use-ipv6=yes/use-ipv6=no/' /etc/avahi/avahi-daemon.conf
sudo systemctl restart avahi-daemon
```

Then flush the client's DNS cache so it drops the stale AAAA record (on macOS):

```bash
sudo dscacheutil -flushcache; sudo killall -HUP mDNSResponder
```

Confirmed 2026-08-30. Persists across reboots (it's a config file change).

### The bigger cause: avahi advertising on the hotspot interface

The IPv6 fix above helped but wasn't the whole story. With `wlan0` running the
`VanControlPanel` hotspot (`10.42.0.1`) and `wlan1` on the HomeNet uplink, avahi
by default advertises `van-pi.local` on **every** interface. A client on HomeNet
would get two answers: the correct `192.168.1.206` from `wlan1`, and a
`0.0.0.0` / "No Such Record" from the isolated hotspot interface. When the
browser picked the `0.0.0.0` answer it hung forever on a null address — the
real "long hang."

Confirmed via `dns-sd -timeout -Q van-pi.local A` on the Mac, which showed both
answers. Fix — restrict avahi to the interfaces that actually route to clients:

```bash
sudo sed -i 's/^#allow-interfaces=.*/allow-interfaces=wlan1,tailscale0/' /etc/avahi/avahi-daemon.conf
sudo systemctl restart avahi-daemon
```

Verify with `curl -m 8 -o /dev/null -w "%{http_code} %{time_total}s\n"
http://van-pi.local/` on the Mac — a fast `302` means it's fixed even if
`dscacheutil` still lists a cached address. **Fully quit and reopen the
browser** (or use a private window) — it caches the failed connection
separately from the OS resolver.

**Note if the hotspot subnet ever needs `van-pi.local` too:** this
deliberately stops advertising there. Hotspot clients use the dnsmasq
`address=/van-pi.local/10.42.0.1` file instead (see the VanHotspot entry
above), which is the correct answer for that subnet — so both paths still
work, each via the right mechanism.

**Superseded 2026-08-31: `wlan0` had to go back in.** `allow-interfaces` is a
single global knob — it governs the Pi's own avahi _resolving other devices'_
`.local` names just as much as it governs _publishing_ `van-pi.local`.
Dropping `wlan0` broke `shelly.py`'s hostname lookups for any Shelly (or the
ESP32 fridge bridge) actually joined to VanHotspot at the time — surfaced as
PS Input 1 showing `reachable: false` while it was the only unit on
VanHotspot and the rest were on HomeNet. `allow-interfaces=wlan0,wlan1,tailscale0`
resolves both: HomeNet clients still get a fast, single-answer `van-pi.local`
(retested 2026-08-31, `302` in 17ms, no regression), and the Pi can resolve
VanHotspot-side devices again. The original hotspot-interface answer must
have been transient/interface-state-dependent rather than a permanent
property of advertising on `wlan0` — worth re-testing if the hang ever
recurs, but re-including `wlan0` did not reproduce it.

### Why there is no single plain hostname for all three networks

Asked 2026-08-31: one URL that works on HomeNet, VanHotspot, and Tailscale
alike. There isn't one, and it's worth writing down why so it isn't
re-chased.

Each network resolves names through a **different authority the Pi does not
control**:

- **HomeNet** — the HomeNet router is the DNS server. It has never heard of any
  Pi hostname. The Pi cannot inject a name into the router's answers. The
  _only_ reason `van-pi.local` works here is that `.local` bypasses the
  router entirely via mDNS multicast.
- **VanHotspot (hotspot)** — the Pi's own dnsmasq is the DNS server, so it
  can answer anything (`.local` via the `address=` file, or any other name).
  But clients special-case `.local` to mDNS and never ask dnsmasq for it —
  and avahi is restricted off this interface (above) — so `.local` fails
  here while the IP `10.42.0.1` works.
- **Tailscale** — its own DNS, which travels with every enrolled device
  regardless of WiFi.

A non-`.local` name like `van.pi` can only be answered where the Pi controls
DNS, i.e. the hotspot only. It cannot work on HomeNet. A `.local` name can't
work on the hotspot. So no single name spans all three.

**The actual one-URL-for-everything answer is Tailscale** — it's the only
layer that sees all networks equally. Rename the machine in the admin console
(`...` → Edit machine name → `van`) to get `http://van`, which works on every
network and from anywhere. Ugly `*.ts.net` name is the only downside, and the
rename fixes that.

### Resolved 2026-09-01: `http://van-pi` is the one URL, and it stays local

This is now the single URL used for everything. Two things had to be true for
it to work everywhere, and both are now in place:

1. **The hotspot has internet** (via the `wlan1`→`wlan0` NAT — see the
   internet-sharing entry). Tailscale needs a coordination path to establish
   connections; before the NAT was restored, `van-pi` couldn't resolve on the
   isolated hotspot. With internet on the hotspot, it does.

2. **Same-network traffic routes directly, not through the internet.**
   Verified: `tailscale ping van-pi` from a device on the same network as the
   Pi returns `pong from van-pi via 192.168.1.206:41641` — the Pi's *local*
   IP, not a Tailscale relay. 8ms, a local hop. So on HomeNet, Starlink, or the
   hotspot, `van-pi` traffic stays on the local network and never leaves it,
   even though the name is resolved via Tailscale.

**The honest caveat:** Tailscale discovers that direct local path via its
coordination servers, which need internet. Once established the direct route
persists even if internet drops. A true cold start with *never any* internet
could fail to establish initially — but since the hotspot now always has
internet, coordination always succeeds and direct local routing kicks in.
In practice: `van-pi` works everywhere and is fast/local when you're near the
Pi. If you're ever fully off-grid with a freshly-booted everything and it
won't resolve, fall back to `http://10.42.0.1` (hotspot) or
`http://van-pi.local` (HomeNet/Starlink), which need no coordination at all.

---

## Tailscale not connecting

```bash
# On Mac
tailscale status
tailscale ping van-pi

# On Pi
ssh todd@van-pi.local 'sudo systemctl status tailscaled'
ssh todd@van-pi.local 'sudo tailscale up'
```

---

## Pi SSH commands reference

```bash
# Shutdown gracefully (before cutting power)
ssh todd@van-pi.local 'sudo shutdown now'

# Reboot
ssh todd@van-pi.local 'sudo reboot'

# Service status
ssh todd@van-pi.local 'sudo systemctl status van-api van-frontend'

# Restart services
ssh todd@van-pi.local 'sudo systemctl restart van-api'
ssh todd@van-pi.local 'sudo systemctl restart van-frontend'

# Live logs
ssh todd@van-pi.local 'sudo journalctl -u van-api -f'

# Check SQLite data
ssh todd@van-pi.local 'sqlite3 ~/van-control-panel/backend/van_power.db "SELECT COUNT(*), source FROM readings_raw GROUP BY source;"'

# Over Tailscale (if mDNS is not working)
ssh todd@van-pi 'echo connected'
```
