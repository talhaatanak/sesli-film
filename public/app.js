const form = document.querySelector("#job-form");
const fileInput = document.querySelector("#video-file");
const fileLabel = document.querySelector("#file-label");
const dropzone = document.querySelector("#dropzone");
const statusPanel = document.querySelector("#job-status");
const submitButton = document.querySelector("#submit-button");
const statusTitle = document.querySelector("#status-title");
const statusMessage = document.querySelector("#status-message");
const statusPercent = document.querySelector("#status-percent");
const progressBar = document.querySelector("#progress-bar");
const livePlayer = document.querySelector("#live-player");
let mode = "upload";

document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    mode = tab.dataset.mode;
    document.querySelectorAll(".tab").forEach((item) => {
      const active = item === tab;
      item.classList.toggle("active", active);
      item.setAttribute("aria-selected", String(active));
    });
    document.querySelector("#upload-panel").classList.toggle("hidden", mode !== "upload");
    document.querySelector("#url-panel").classList.toggle("hidden", mode !== "url");
  });
});

fileInput.addEventListener("change", () => {
  const file = fileInput.files?.[0];
  if (file) fileLabel.textContent = `${file.name} · ${(file.size / 1024 / 1024).toFixed(1)} MB`;
});

for (const eventName of ["dragenter", "dragover"]) {
  dropzone.addEventListener(eventName, (event) => {
    event.preventDefault();
    dropzone.classList.add("dragging");
  });
}
for (const eventName of ["dragleave", "drop"]) {
  dropzone.addEventListener(eventName, (event) => {
    event.preventDefault();
    dropzone.classList.remove("dragging");
  });
}
dropzone.addEventListener("drop", (event) => {
  const file = event.dataTransfer?.files?.[0];
  if (!file) return;
  const transfer = new DataTransfer();
  transfer.items.add(file);
  fileInput.files = transfer.files;
  fileInput.dispatchEvent(new Event("change"));
});

function showStatus(title, message, progress, failed = false) {
  statusPanel.classList.remove("hidden");
  statusTitle.textContent = title;
  statusMessage.textContent = message;
  statusPercent.textContent = `${Math.round(progress)}%`;
  progressBar.style.width = `${Math.max(0, Math.min(progress, 100))}%`;
  statusPanel.querySelector(".status-spinner").classList.toggle("hidden", !failed && progress >= 100);
  livePlayer.classList.add("hidden");
  if (failed) {
    statusPanel.querySelector(".status-spinner").classList.add("hidden");
    statusPercent.textContent = "!";
  }
}

function startLiveSpeech(player, segments, language) {
  if (!("speechSynthesis" in window) || segments.length === 0) {
    statusMessage.textContent = "Bu tarayıcı canlı seslendirmeyi desteklemiyor.";
    return;
  }

  const spoken = new Set();
  const languageTags = {
    tr: "tr-TR",
    en: "en-US",
    uk: "uk-UA",
    es: "es-ES",
    fr: "fr-FR",
    de: "de-DE",
    it: "it-IT",
    pt: "pt-PT",
    ar: "ar-SA",
    ru: "ru-RU",
    ja: "ja-JP",
    ko: "ko-KR",
    zh: "zh-CN",
    hi: "hi-IN",
    nl: "nl-NL",
  };
  const lang = languageTags[language] || "en-US";
  let voices = window.speechSynthesis.getVoices();

  function chooseVoice(gender) {
    const languageVoices = voices.filter((voice) => {
      const voiceLang = voice.lang.toLowerCase().replace("_", "-");
      return voiceLang === lang.toLowerCase() ||
        voiceLang.startsWith(lang.split("-")[0].toLower());
    });
    const candidates = languageVoices.length > 0 ? languageVoices : voices;
    if (candidates.length === 0) return null;

    const femaleHints = ["female", "woman", "zira", "samantha", "susan", "aria", "jenny", "sara", "victoria", "hazel", "heather", "kate", "ana", "emma", "katja", "julie", "karen"];
    const maleHints = ["male", "man", "david", "mark", "george", "guy", "daniel", "alex", "tom", "fred", "kevin", "pavel", "ryan", "christopher", "evan", "sebastian", "ravi"];

    const scored = candidates.map((voice) => {
      const name = `${voice.name} ${voice.lang}`.toLowerCase();
      const hints = gender === "female" ? femaleHints : maleHints;
      const otherHints = gender === "female" ? maleHints : femaleHints;
      let score = voice.localService ? 20 : 10;
      if (hints.some((hint) => name.includes(hint))) score += 30;
      if (otherHints.some((hint) => name.includes(hint))) score -= 30;
      if (name.includes("google")) score += 5;
      return { voice, score };
    });
    scored.sort((left, right) => right.score - left.score);
    return scored[0]?.voice || null;
  }

  let femaleVoice = chooseVoice("female");
  let maleVoice = chooseVoice("male");
  window.speechSynthesis.addEventListener("voiceschanged", () => {
    voices = window.speechSynthesis.getVoices();
    femaleVoice = chooseVoice("female");
    maleVoice = chooseVoice("male");
  });

  player.addEventListener("timeupdate", () => {
    const now = player.currentTime;
    const segment = segments.find((item) => now >= item.start && now <= item.end);
    if (!segment) {
      player.volume = 1;
      return;
    }

    player.volume = 0.12;
    const key = `${segment.start}-${segment.end}-${segment.text}`;
    if (spoken.has(key)) return;
    spoken.add(key);

    const utterance = new SpeechSynthesisUtterance(segment.text);
    utterance.lang = lang;
    const gender = segment.gender === "female" || segment.gender === "male"
      ? segment.gender
      : "male";
    const chosenVoice = gender === "female" ? femaleVoice : maleVoice;
    if (chosenVoice) utterance.voice = chosenVoice;
    utterance.pitch = gender === "female" ? 1.18 : 0.78;
    utterance.rate = gender === "female" ? 1 : 0.88;
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(utterance);
  });
}

async function watchJob(jobId) {
  while (true) {
    const response = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "İş durumu alınamadı.");
    showStatus(data.status === "done" ? "Çevirin hazır" : data.status === "error" ? "İşlem tamamlanamadı" : "Sesli çeviri hazırlanıyor", data.message, data.progress);
    if (data.status === "done") {
      livePlayer.src = `/api/jobs/${encodeURIComponent(jobId)}/source`;
      livePlayer.classList.remove("hidden");
      livePlayer.play().catch(() => {});
      statusPanel.querySelector(".status-spinner").classList.add("hidden");
      statusTitle.textContent = "Canlı çeviri hazır";
      statusMessage.textContent = "Konuşmacı tonu kadın/erkek tarayıcı sesleriyle otomatik eşleştiriliyor.";
      startLiveSpeech(livePlayer, data.segments || [], document.querySelector("#language").value);
      return;
    }
    if (data.status === "error") throw new Error(data.message);
    await new Promise((resolve) => setTimeout(resolve, 2500));
  }
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const rights = document.querySelector("#rights").checked;
  if (!rights) {
    showStatus("Onay gerekiyor", "Yalnızca işleme hakkınız olan içerikler için devam edebilirsiniz.", 0, true);
    return;
  }

  const body = new FormData();
  body.set("language", document.querySelector("#language").value);
  body.set("rightsConfirmed", "true");
  if (mode === "upload") {
    const file = fileInput.files?.[0];
    if (!file) {
      showStatus("Video seçilmedi", "Lütfen çevirmek istediğiniz video dosyasını seçin.", 0, true);
      return;
    }
    body.set("video", file);
  } else {
    const url = document.querySelector("#video-url").value.trim();
    if (!url) {
      showStatus("Bağlantı gerekli", "Lütfen herkese açık doğrudan video bağlantısını girin.", 0, true);
      return;
    }
    body.set("url", url);
  }

  submitButton.disabled = true;
  livePlayer.classList.add("hidden");
  showStatus("İstek gönderiliyor", "Bağlantı ve içerik güvenli şekilde doğrulanıyor.", 3);
  try {
    const response = await fetch("/api/jobs", { method: "POST", body });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "İş başlatılamadı.");
    await watchJob(data.id);
  } catch (error) {
    showStatus("İşlem tamamlanamadı", error instanceof Error ? error.message : "Beklenmeyen bir hata oluştu.", 0, true);
  } finally {
    submitButton.disabled = false;
  }
});
