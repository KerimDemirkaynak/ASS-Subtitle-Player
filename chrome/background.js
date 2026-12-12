importScripts("scripts.js", "providers.js");
// =========================================================================
// ASS Subtitle Player - background.js (MV3 service worker)
// =========================================================================

const OS_API_KEY = "jKrCXu3qO8z7OSYtS1LE1FxuF0GSPisC";
const OS_BASE = "https://api.opensubtitles.com/api/v1";

async function searchSubtitles(query, lang) {
    const params = new URLSearchParams();
    params.set("query", query);
    if (lang) params.set("languages", lang);

    const res = await fetch(`${OS_BASE}/subtitles?${params.toString()}`, {
        method: "GET",
        headers: {
            "Api-Key": OS_API_KEY,
            "Accept": "application/json"
        }
    });

    if (!res.ok) {
        throw new Error(`OpenSubtitles search failed: HTTP ${res.status}`);
    }
    const json = await res.json();
    const items = Array.isArray(json.data) ? json.data : [];

    return items.slice(0, 15).map(item => {
        const attr = item.attributes || {};
        const file = (attr.files && attr.files[0]) || {};
        const feature = attr.feature_details || {};
        return {
            file_id: file.file_id,
            file_name: file.file_name || attr.release || "altyazi.srt",
            release: attr.release || "",
            language: attr.language || "",
            title: feature.title || attr.feature_details?.movie_name || "",
            year: feature.year || "",
            download_count: attr.download_count || 0,
            ratings: attr.ratings || null
        };
    }).filter(r => r.file_id);
}

async function downloadSubtitle(fileId) {
    const res = await fetch(`${OS_BASE}/download`, {
        method: "POST",
        headers: {
            "Api-Key": OS_API_KEY,
            "Content-Type": "application/json",
            "Accept": "application/json"
        },
        body: JSON.stringify({ file_id: fileId })
    });

    if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw new Error(`OpenSubtitles download failed: HTTP ${res.status} ${errText}`);
    }
    const json = await res.json();
    if (!json.link) {
        throw new Error(json.message || "Could not get a download link.");
    }

    const fileRes = await fetch(json.link);
    if (!fileRes.ok) {
        throw new Error(`Couldn't download the subtitle file: HTTP ${fileRes.status}`);
    }
    const text = await fileRes.text();
    return { text, fileName: json.file_name || "altyazi.srt" };
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.type === "OS_SEARCH") {
        searchSubtitles(request.query, request.lang)
            .then(results => sendResponse({ ok: true, results }))
            .catch(err => sendResponse({ ok: false, error: err.message }));
        return true; 
    }

    // A video iframe asks for the file picker to be shown in the top page
    if (request.type === "OPEN_PICKER_TOP" && sender.tab) {
        chrome.tabs.sendMessage(sender.tab.id, { type: "SHOW_PICKER_TOP", target: request.target }, { frameId: 0 })
            .then(res => sendResponse(res || { ok: false }))
            .catch(() => sendResponse({ ok: false }));
        return true;
    }

    // The top-page picker has no video itself: forward the chosen subtitle to all frames of the tab
    if (request.type === "RELAY_SUBTITLE" && sender.tab) {
        chrome.tabs.sendMessage(sender.tab.id, {
            type: "LOAD_SUBTITLE_TEXT", text: request.text, ext: request.ext, name: request.name, target: request.target
        }).catch(() => {});
        return;
    }

    if (request.type === "OS_DOWNLOAD") {
        downloadSubtitle(request.file_id)
            .then(data => sendResponse({ ok: true, ...data }))
            .catch(err => sendResponse({ ok: false, error: err.message }));
        return true;
    }
});


// Only explicitly opted-in installations can send subtitle text to the selected provider.
let aspTranslationRevision = 0;
const aspActiveRequests = new Set();
async function aspTranslationAllowed() {
    const {translationEnabled,isEnabled} = await chrome.storage.local.get(["translationEnabled","isEnabled"]);
    if (translationEnabled !== true || isEnabled === false) return false;
    if (chrome.runtime.getManifest().browser_specific_settings?.gecko) {
        return typeof browser !== "undefined" && !!browser.permissions &&
            await browser.permissions.contains({data_collection:["websiteContent"]});
    }
    return true;
}
chrome.storage.onChanged.addListener((changes,area) => {
    if (area === "local" && (changes.translationEnabled || changes.tl || changes.isEnabled)) {
        aspTranslationRevision++;
        for (const controller of aspActiveRequests) controller.abort();
        if (tlCache) tlCache.clear();
        chrome.storage.local.remove("tlcache").catch(() => {});
    }
});
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.type !== "ASP_TRANSLATE") return;
    (async () => {
        if (!(await aspTranslationAllowed())) throw new Error("Translation is disabled or permission is missing");
        if (!Array.isArray(request.lines) || request.lines.length < 1 || request.lines.length > 12 ||
            request.lines.some(s => typeof s !== "string" || s.length > 12000)) throw new Error("Invalid translation request");
        const revision = aspTranslationRevision;
        const out = await tlTranslate(request.lines, []);
        if (revision !== aspTranslationRevision) throw new Error("Translation settings changed");
        if (!(await aspTranslationAllowed())) throw new Error("Translation is disabled");
        return {ok:true, out};
    })().then(sendResponse, err => sendResponse({ok:false,error:String(err.message || err)}));
    return true;
});
