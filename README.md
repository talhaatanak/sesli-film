# SesliFilm

SesliFilm creates a translated audio track for video the user is authorized to process. It uses OpenAI's Realtime translation service, keeps the original video, and mixes a quiet version of the source audio under the translated voice when the source has an audio track. It does not clone actors' voices; generated speech is AI-produced.

## Run locally

Requirements: Node.js 22.6+, npm, and an OpenAI API key with access to `gpt-realtime-translate`.

```powershell
npm install
$env:OPENAI_API_KEY = "your-project-key"
npm run build
npm start
```

Open `http://localhost:3000`. The service accepts uploads and direct, public HTTPS video-file URLs. It rejects URL redirects and private/reserved IP destinations to reduce SSRF risk. Supported inputs are limited to 250 MB and 60 minutes. Jobs use temporary local storage and are removed after two hours; a process restart clears in-progress jobs.

Media is sent to OpenAI for voice translation. Only upload or link to content you have the right to process. The generated voice is not a recreation of the original actor.

## Deploy to Render

Connect this repository as a Render Web Service (or deploy its Blueprint). `render.yaml` defines a free Node service. Add `OPENAI_API_KEY` in the Render environment settings before starting a translation. The key is never sent to the browser or written to job files. Provider usage is billed separately by OpenAI; Render's free plan may sleep and has limited CPU and temporary storage, so long videos can take a while or exceed free-tier resources.
