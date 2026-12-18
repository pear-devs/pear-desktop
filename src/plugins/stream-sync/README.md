# StreamSync Plugin for Pear Desktop

Synchronized playback for Pear Desktop: one person hosts, everyone else follows.

## Self-Hosting Your Own Cloudflare Relay (Beginner-Friendly Guide)

By default, StreamSync uses a shared community relay (`https://streamsync-relay.streamsync-app.workers.dev`). If you host large watch-parties or streams, setting up your own private Cloudflare relay takes about 3 minutes and avoids shared daily limits.

### Free vs. Paid Cloudflare Plans

- **Workers Free ($0/month):** Includes 100,000 requests/day and SQLite Durable Objects. Great for friend groups and small rooms (automatically uses HTTP polling if a room gets busy).
- **Workers Paid ($5/month):** Includes 10M requests/month. Best for large streams and public rooms (keeps everyone on real-time WebSockets).

### Step-by-Step Setup (Windows, macOS, & Linux)

#### 1. Install Prerequisites

- **Node.js (Required):** Download and install the LTS version from [nodejs.org](https://nodejs.org).
- **Git (Optional):** Install from [git-scm.com](https://git-scm.com), or click **Code -> Download ZIP** on the [StreamSync repository](https://github.com/MarijuanJii/streamsync) and extract it. The archive extracts to a `streamsync-main` folder; the relay lives in its `relay/` subdirectory.

#### 2. Create a Free Cloudflare Account

- Sign up at [https://cloudflare.com](https://cloudflare.com). A free `*.workers.dev` subdomain is included automatically—you do not need to buy a domain.

#### 3. Open Your Terminal in the Relay Folder

- **Windows:** Open the extracted `streamsync-main` folder, click the address bar at the top, type `powershell`, and press **Enter**.
- **macOS / Linux:** Open Terminal and `cd` into your downloaded `streamsync-main` folder.

Move into the `relay` folder:

```bash
cd relay
```

#### 4. Log In and Deploy

First, log in to Cloudflare (opens your browser—click **Allow**):

```bash
npx -y wrangler login
```

Then deploy with **one command** matching your Cloudflare plan:

- **Free plan ($0/mo):**
  ```bash
  npx -y wrangler deploy
  ```
- **Paid plan ($5/mo):**
  ```bash
  npx -y wrangler deploy --var RELAY_TIER:paid
  ```

Wrangler automatically provisions the SQLite Durable Objects (`RoomDurableObject` and `DirectoryDurableObject`) and prints your personal URL (e.g., `https://streamsync-relay.<your-name>.workers.dev`).

#### 5. Connect StreamSync

Copy your new `*.workers.dev` URL and paste it into **Relay origin** (and **Directory relay**) inside the StreamSync panel. Any invite link you copy will now automatically use your private relay!

## Streamer Setup (OBS & Copyright Safety)

To avoid DMCA claims or VOD muting while streaming:

- **Route Pear Desktop audio out of your OBS stream/VOD track:** Use Application Audio Capture (Windows/Linux PipeWire/PulseAudio) or a virtual audio sink so you hear Pear Desktop locally without sending its audio to Twitch/YouTube.
- **Enable Stream Mode (`-2.5 s` offset):** Turn on **Stream Mode** in the StreamSync panel so listeners stay synced with your encoded video stream delay.
- **Share your Room ID or invite link in chat:** Listeners stream audio directly from YouTube Music on their own devices rather than through your broadcast.
