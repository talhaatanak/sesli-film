# SesliFilm

SesliFilm creates live translated speech for video the user is authorized to process. Deepgram transcribes and diarizes speech, DeepL translates each grouped utterance, and the browser's Web Speech API speaks the translated text while the original video plays. No paid text-to-speech service is required. Speaker voice gender is estimated from pitch; this is a rough heuristic, not identity or voice cloning.

## Run locally

Requirements: Node.js 22.6+, npm, a Deepgram API key, and a DeepL API key.

```powershell
npm install
$env:DEEPGRAM_API_KEY = "your-deepgram-key"
$env:DEEPL_API_KEY = "your-deepl-key"

npm run build
npm start
```

Open `http://localhost:3000`. The service accepts uploads and direct, public HTTPS video-file URLs. It rejects URL redirects and private/reserved IP destinations to reduce SSRF risk. Supported inputs are limited to 250 MB and 60 minutes. Jobs use temporary local storage and are removed after two hours; a process restart clears in-progress jobs.

Audio is sent to Deepgram for transcription, recognized text is sent to DeepL for translation, and each translated segment is spoken by the browser at its original timeline position. Only upload or link to content you have the right to process. Generated voices do not recreate actors.

## Deploy to Render

Connect this repository as a Render Web Service (or deploy its Blueprint). `render.yaml` defines a free Node service. Add `DEEPGRAM_API_KEY` and `DEEPL_API_KEY` in the Render environment settings before starting a translation. The keys are never sent to the browser or written to job files. Provider usage is billed separately; browser speech synthesis has no OpenAI cost, but Render's free plan may sleep and has limited CPU and temporary storage, so long videos can take a while or exceed free-tier resources.
