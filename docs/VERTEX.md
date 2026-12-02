# Running Chaukas without an API key

Chaukas can reach Gemini through **Vertex AI** on Google Cloud instead of an AI Studio key. There is no key
anywhere: you sign in once on this machine and the library fetches a short-lived token for each call.

Three reasons to prefer it:

- Usage bills to a Google Cloud project, so a Cloud credit pays for it, and **the same project also covers
  Chirp 3 and Cloud Run**. One project, one bill, one credit.
- It is the only route when an organisation's security policy disallows API keys.
- It is how this will authenticate on Cloud Run, where the service account supplies tokens and there is no
  key to store. Cloud Run uses an attached runtime service account, not this
  machine's personal ADC. See [restricted Cloud Run setup](CLOUD_RUN.md).

---

## Once, on this machine

**1. Install the Google Cloud CLI.** Skip if `gcloud --version` already answers.

```bash
brew install --cask google-cloud-sdk
```

If Homebrew is not there, use the installer at https://cloud.google.com/sdk/docs/install-sdk

**2. Sign in.** This opens a browser. Use the Google account that owns the project your credit sits on.

```bash
gcloud auth application-default login
```

This writes `~/.config/gcloud/application_default_credentials.json`. It is a token store on your own
machine, not a key in the project, and it never goes near this repository.

**3. Find your project id** (it is not the display name):

```bash
gcloud projects list
```

**4. Turn on the Vertex AI API** for it:

```bash
gcloud services enable aiplatform.googleapis.com --project=YOUR_PROJECT_ID
```

---

## In the project

Put this in `secrets.env` (it is git-ignored, so it never leaves the machine):

```
USE_VERTEX=true
GOOGLE_CLOUD_PROJECT=YOUR_PROJECT_ID
GOOGLE_CLOUD_LOCATION=global
```

Leave `GEMINI_API_KEY` empty. When `USE_VERTEX=true` the key is ignored anyway.

---

## Check before you run

```bash
npm run check
```

It reports four things and tells you the one command that fixes each: whether the sign-in is where it should
be, which models this project can actually see, whether a text call works, and whether a Live voice session
opens. Fix anything marked with a cross and run it again.

Then start the app as usual (double-click `start.command`, or `npm start`).

---

## If a model name is wrong

The most likely failure, and it is not a real problem. **Model names are not spelled the same on AI Studio
and Vertex AI, and a valid model may not be available in the selected region.**
The second listener now defaults to `gemini-3.5-flash` at its separate `global` endpoint.

Step 2 of `npm run check` prints the names this project can see, split into live-capable and flash. Pick from
that list and put them in `secrets.env`:

```
LIVE_MODEL=<a live-capable name from step 2>
SECOND_LISTEN_MODEL=<a flash name from step 2>
SECOND_LISTEN_LOCATION=global
```

Run `npm run check` again. Nothing else in the code needs changing.

**Known to work on Vertex AI, checked 27 Nov 2026** (region `global`):

```
LIVE_MODEL=gemini-live-2.5-flash-native-audio
SECOND_LISTEN_MODEL=gemini-3.6-flash
```

The other live-capable names a project usually sees are `gemini-3.5-transcribe-live` and
`gemini-3.5-live-translate-preview`. Neither is right here: they transcribe or translate and do not call
tools, and Chaukas needs tool calling. `gemini-live-2.5-flash-native-audio` is the general-purpose one.

---

## Region

The second listener uses `SECOND_LISTEN_LOCATION`, independently of Live's
`GOOGLE_CLOUD_LOCATION`. On 28 Nov, the old `gemini-flash-latest` alias returned
404 through Vertex in `us-central1`; `gemini-3.5-flash` in `global` correctly
identified `MCH-014` from synthesized Hindi speech. This proves a real API call,
not human-microphone or factory-noise accuracy. If an explicit old
`SECOND_LISTEN_MODEL` remains in `secrets.env`, update it; environment overrides
still take precedence.

`global` is the safest starting point: not every region serves the Live models. Once a session works, try
`asia-south1` (Mumbai) and compare the latency, since that is where this would be deployed. If Mumbai does
not serve the Live model, `global` stays and the deployment note in the blueprint needs updating.
