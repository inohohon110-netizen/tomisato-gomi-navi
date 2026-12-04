const SEARCH_HISTORY_STORAGE_KEY = "gomi_search_history_v1";
const GOMI_DATA_URL = "./gomi.json";

let garbageData = [];
let currentResults = [];
let currentKana = "";
let currentKubun = "";
let currentHighlightKeyword = "";
let displayLimit = 50;
let scrollObserver = null;
let searchHistory = [];
let historySaveTimer = null;
let isResettingScreen = false;
let model = null;

// --------------------
// 文字列正規化・エスケープ
// --------------------
function normalizeText(str) {
    return String(str || "")
        .replace(/<br\s*\/?>/gi, " ")
        .replace(/[\r\n]+/g, " ")
        .normalize("NFKC")
        .toLowerCase()
        .replace(/\s+/g, " ")
        .trim();
}

function escapeHtml(str) {
    return String(str || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function formatDisplayText(str) {
    return escapeHtml(
        String(str || "")
            .replace(/<br\s*\/?>/gi, " ")
            .replace(/[\r\n]+/g, " ")
            .normalize("NFKC")
            .replace(/\s+/g, " ")
            .trim()
    );
}

function highlightText(text, keyword) {
    const safeText = formatDisplayText(text);
    const normKeyword = normalizeText(keyword);
    if (!normKeyword) return safeText;

    const escapedKeyword = normKeyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(`(${escapedKeyword})`, "gi");
    return safeText.replace(regex, "<mark>$1</mark>");
}

// --------------------
// gomi.json 読み込み
// --------------------
async function loadGarbageData() {
    const resultCountEl = document.getElementById("resultCount");
    try {
        const res = await fetch(GOMI_DATA_URL, { cache: "no-store" });
        if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
        }
        const data = await res.json();
        garbageData = Array.isArray(data) ? data : [];
    } catch (err) {
        console.error("gomi.json の読み込みに失敗しました:", err);
        garbageData = [];
        if (resultCountEl) {
            resultCountEl.innerHTML = "ごみデータの読み込みに失敗しました。";
        }
    }
}

// --------------------
// 検索履歴の localStorage 連携
// --------------------
function loadSearchHistory() {
    try {
        const raw = localStorage.getItem(SEARCH_HISTORY_STORAGE_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        return parsed
            .map(word => normalizeText(String(word || "").trim()))
            .filter(Boolean)
            .slice(0, 10);
    } catch (err) {
        console.warn("検索履歴の読み込みに失敗しました:", err);
        return [];
    }
}

function saveSearchHistory() {
    try {
        localStorage.setItem(SEARCH_HISTORY_STORAGE_KEY, JSON.stringify(searchHistory));
    } catch (err) {
        console.warn("検索履歴の保存に失敗しました:", err);
    }
}

function removeStoredSearchHistory() {
    try {
        localStorage.removeItem(SEARCH_HISTORY_STORAGE_KEY);
    } catch (err) {
        console.warn("検索履歴の削除に失敗しました:", err);
    }
}

function recordSearchHistory(rawWord) {
    const word = normalizeText(String(rawWord || "").trim());
    if (!word) return;

    searchHistory = searchHistory.filter(item => item !== word);
    searchHistory.unshift(word);
    searchHistory = searchHistory.slice(0, 10);
    saveSearchHistory();
    updateHistory();
}

function updateHistory() {
    const area = document.getElementById("searchHistory");
    if (!area) return;

    let html = `
    <h4>🕒 最近の検索</h4>
    <button
      type="button"
      onpointerdown="isResettingScreen = true;"
      onmousedown="isResettingScreen = true;"
      onclick="clearHistory()">
    🔄 画面リセット
    </button>
    <br><br>
    `;

    if (searchHistory.length === 0) {
        html += `<p class="history-empty">まだ検索履歴はありません。</p>`;
    } else {
        searchHistory.forEach((word) => {
            const escapedWord = escapeHtml(word);
            html += `<button type="button" class="historyBtn" onclick="applyHistoryWord('${escapedWord}')">${escapedWord}</button> `;
        });
    }

    area.innerHTML = html;
}

function applyHistoryWord(word) {
    const searchBox = document.getElementById("searchBox");
    if (!searchBox) return;

    searchBox.value = word;
    updateClearSearchButton();
    performSearch();
    recordSearchHistory(word);
}

// --------------------
// オフライン案内・AIモデル読み込み
// --------------------
function getOfflineAiGuideMessage() {
    return "オフラインのためAI判定は使えません。文字または五十音で検索してください。";
}

function showOfflineAiNotice(targetEl) {
    if (!targetEl) return;
    targetEl.innerHTML = getOfflineAiGuideMessage();
}

async function loadModel() {
    const aiResultEl = document.getElementById("aiResult");

    if (!navigator.onLine) {
        model = null;
        showOfflineAiNotice(aiResultEl);
        return;
    }

    try {
        if (aiResultEl) {
            aiResultEl.innerHTML = "AIモデル読込中...";
        }
        model = await mobilenet.load();
        if (aiResultEl) {
            aiResultEl.innerHTML = "AI準備完了";
        }
    } catch (err) {
        console.error("AIモデル読込エラー:", err);
        model = null;
        if (!navigator.onLine) {
            showOfflineAiNotice(aiResultEl);
        } else if (aiResultEl) {
            aiResultEl.innerHTML = "AIモデルを読み込めませんでした。文字または五十音で検索してください。";
        }
    }
}

// --------------------
// 検索・五十音・区分絞り込み・描画
// --------------------
function matchesKana(item, targetKana) {
    if (!targetKana) return true;
    const normTarget = normalizeText(targetKana);
    const normYomi = normalizeText(item.yomi);
    return normYomi === normTarget || normYomi.startsWith(normTarget);
}

function matchesKubun(item, targetKubun) {
    if (!targetKubun) return true;
    return normalizeText(item.kubun).includes(normalizeText(targetKubun));
}

function getSearchPriority(item, normKeyword) {
    if (!normKeyword) return 0;

    const normName = normalizeText(item.name);
    const normHinmoku = normalizeText(item.hinmoku);
    const normType = normalizeText(item.type);
    const normYomi = normalizeText(item.yomi);
    const normKubun = normalizeText(item.kubun);
    const normMethod = normalizeText(item.method);
    const normCarry = normalizeText(item.carry);

    if (normName.startsWith(normKeyword)) return 1;
    if (normName.includes(normKeyword)) return 2;

    if (
        normHinmoku.includes(normKeyword) ||
        normType.includes(normKeyword) ||
        normYomi.includes(normKeyword) ||
        normKubun.includes(normKeyword)
    ) {
        return 3;
    }

    if (normMethod.includes(normKeyword) || normCarry.includes(normKeyword)) {
        return 4;
    }

    return 99;
}

function matchesKeyword(item, keyword) {
    const normKeyword = normalizeText(keyword);
    if (!normKeyword) return true;
    return getSearchPriority(item, normKeyword) < 99;
}

function performSearch() {
    const searchBox = document.getElementById("searchBox");
    const keyword = searchBox ? searchBox.value : "";
    const normKeyword = normalizeText(keyword);

    currentHighlightKeyword = normKeyword;
    displayLimit = 50;

    if (!normKeyword && !currentKana && !currentKubun) {
        currentResults = [];
        renderResults();
        return;
    }

    currentResults = garbageData
        .filter(item =>
            matchesKana(item, currentKana) &&
            matchesKubun(item, currentKubun) &&
            matchesKeyword(item, normKeyword)
        )
        .sort((a, b) => {
            if (!normKeyword) return 0;
            const priorityDiff = getSearchPriority(a, normKeyword) - getSearchPriority(b, normKeyword);
            if (priorityDiff !== 0) return priorityDiff;
            return normalizeText(a.name).localeCompare(normalizeText(b.name), "ja");
        });

    renderResults();
}

function renderResults() {
    const resultCountEl = document.getElementById("resultCount");
    const resultEl = document.getElementById("result");

    if (scrollObserver) {
        scrollObserver.disconnect();
        scrollObserver = null;
    }

    if (!resultCountEl || !resultEl) return;

    const searchBox = document.getElementById("searchBox");
    const hasKeyword = Boolean(searchBox && normalizeText(searchBox.value));

    if (!hasKeyword && !currentKana && !currentKubun) {
        resultCountEl.innerHTML = "";
        resultEl.innerHTML = "";
        updateGoTopButtonVisibility();
        return;
    }

    const total = currentResults.length;
    resultCountEl.innerHTML = `検索結果：<strong>${total}</strong>件`;

    if (total === 0) {
        resultEl.innerHTML = `<p class="no-result">該当するごみ分別情報が見つかりませんでした。</p>`;
        updateGoTopButtonVisibility();
        return;
    }

    const sliceItems = currentResults.slice(0, displayLimit);
    const cardsHtml = sliceItems.map((item) => {
        const nameHtml = highlightText(item.name, currentHighlightKeyword);
        const kubunHtml = highlightText(item.kubun, currentHighlightKeyword);
        const typeHtml = item.type ? `<p><b>種類：</b>${highlightText(item.type, currentHighlightKeyword)}</p>` : "";
        const hinmokuHtml = item.hinmoku ? `<p><b>品目：</b>${highlightText(item.hinmoku, currentHighlightKeyword)}</p>` : "";
        const methodHtml = item.method ? `<p><b>出し方：</b>${highlightText(item.method, currentHighlightKeyword)}</p>` : "";
        const carryHtml = item.carry ? `<p><b>搬入先：</b>${highlightText(item.carry, currentHighlightKeyword)}</p>` : "";

        return `
        <details class="result-card accordion-card">
            <summary class="accordion-summary">
                <div class="accordion-title-group">
                    <span class="accordion-name">${nameHtml}</span>
                    <span class="accordion-kubun">${kubunHtml}</span>
                </div>
                <span class="accordion-icon" aria-hidden="true">▼</span>
            </summary>
            <div class="accordion-body">
                ${typeHtml}
                ${hinmokuHtml}
                ${methodHtml}
                ${carryHtml}
            </div>
        </details>
        `;
    }).join("");

    const loadMoreHtml = total > displayLimit
        ? `<div id="loadMoreSentinel" class="load-more">さらに表示中（${sliceItems.length} / ${total}件）</div>`
        : "";

    resultEl.innerHTML = cardsHtml + loadMoreHtml;
    setupInfiniteScroll();
    updateGoTopButtonVisibility();
}

function setupInfiniteScroll() {
    const sentinel = document.getElementById("loadMoreSentinel");
    if (!sentinel || typeof IntersectionObserver === "undefined") return;

    scrollObserver = new IntersectionObserver((entries) => {
        entries.forEach((entry) => {
            if (entry.isIntersecting && displayLimit < currentResults.length) {
                displayLimit += 50;
                renderResults();
            }
        });
    }, { rootMargin: "200px" });

    scrollObserver.observe(sentinel);
}

function filterByKana(kana, clickedBtn = null) {
    currentKana = normalizeText(kana);
    clearActiveButtons();
    if (clickedBtn) {
        clickedBtn.classList.add("active");
    }
    performSearch();
}

function setKana(kana) {
    const clickedBtn = document.getElementById(`btn-${kana}`);
    filterByKana(kana, clickedBtn);
}

function filterByKubun(kubun, clickedBtn = null) {
    currentKubun = normalizeText(kubun);
    clearActiveButtons();
    if (clickedBtn) {
        clickedBtn.classList.add("active");
    }
    performSearch();
}

function filterKubun(kubun) {
    const idMap = {
        "": "btn-all",
        "燃えるごみ": "btn-burn",
        "燃えないごみ": "btn-nonburn",
        "資源物": "btn-resource",
        "粗大ごみ": "btn-bulky"
    };
    const btnId = idMap[kubun] || null;
    const clickedBtn = btnId ? document.getElementById(btnId) : null;
    filterByKubun(kubun, clickedBtn);
}

// --------------------
// 画面リセット・フィルタークリア
// --------------------
function resetPreviewAndCamera() {
    const previewEl = document.getElementById("preview");
    if (previewEl) {
        if (previewEl.dataset.objectUrl) {
            URL.revokeObjectURL(previewEl.dataset.objectUrl);
            delete previewEl.dataset.objectUrl;
        }
        previewEl.src = "";
        previewEl.style.display = "none";
    }

    const cameraInputEl = document.getElementById("cameraInput");
    if (cameraInputEl) {
        cameraInputEl.value = "";
    }

    const aiButton = document.getElementById("aiButton");
    if (aiButton) {
        aiButton.disabled = false;
    }
}

function resetDisplayStateOnly() {
    clearTimeout(historySaveTimer);
    historySaveTimer = null;

    if (scrollObserver) {
        scrollObserver.disconnect();
        scrollObserver = null;
    }

    displayLimit = 50;
    currentKana = "";
    currentKubun = "";
    currentHighlightKeyword = "";
    currentResults = [];

    const searchBox = document.getElementById("searchBox");
    if (searchBox) {
        searchBox.value = "";
        updateClearSearchButton();
    }

    const resultCountEl = document.getElementById("resultCount");
    if (resultCountEl) {
        resultCountEl.innerHTML = "";
    }

    const resultEl = document.getElementById("result");
    if (resultEl) {
        resultEl.innerHTML = "";
    }

    const aiResultEl = document.getElementById("aiResult");
    if (aiResultEl) {
        if (model) {
            aiResultEl.innerHTML = "AI準備完了";
        } else if (!navigator.onLine) {
            showOfflineAiNotice(aiResultEl);
        } else {
            aiResultEl.innerHTML = "";
        }
    }

    const aiKubunEl = document.getElementById("aiKubun");
    if (aiKubunEl) {
        aiKubunEl.innerHTML = "";
    }

    resetPreviewAndCamera();
    clearActiveButtons();
    updateGoTopButtonVisibility();
}

function clearHistory() {
    try {
        searchHistory = [];
        removeStoredSearchHistory();
        updateHistory();
        resetDisplayStateOnly();
    } finally {
        isResettingScreen = false;
    }
}

function clearFilter() {
    resetDisplayStateOnly();
}

function clearActiveButtons() {
    document.querySelectorAll(".active").forEach((btn) => {
        btn.classList.remove("active");
    });
}

function updateClearSearchButton() {
    const searchBox = document.getElementById("searchBox");
    const clearBtn = document.getElementById("clearSearchBtn");
    if (!searchBox || !clearBtn) return;

    clearBtn.style.display = searchBox.value.trim() !== "" ? "inline-flex" : "none";
}

function clearSearchInput() {
    clearTimeout(historySaveTimer);
    historySaveTimer = null;

    const searchBox = document.getElementById("searchBox");
    if (searchBox) {
        searchBox.value = "";
        updateClearSearchButton();
        performSearch();
        searchBox.focus();
    }
}

function updateGoTopButtonVisibility() {
    const goTopBtn = document.getElementById("goTopBtn");
    if (!goTopBtn) return;

    goTopBtn.style.display = window.scrollY > 300 ? "block" : "none";
}

function scrollToTop() {
    window.scrollTo({
        top: 0,
        behavior: "smooth"
    });
}

// --------------------
// AI画像判定
// --------------------
async function analyzeImage() {
    const preview = document.getElementById("preview");
    const aiButton = document.getElementById("aiButton");
    const aiResultEl = document.getElementById("aiResult");
    const aiKubunEl = document.getElementById("aiKubun");

    if (!preview || !preview.src || preview.style.display === "none") {
        if (aiResultEl) {
            aiResultEl.innerHTML = !navigator.onLine && !model
                ? getOfflineAiGuideMessage()
                : "先に「カメラで撮る・選ぶ」から写真を選択してください。";
        }
        return;
    }

    if (!navigator.onLine && !model) {
        showOfflineAiNotice(aiResultEl);
        return;
    }

    if (!model) {
        if (aiResultEl) {
            aiResultEl.innerHTML = "AIモデル読込中です。少し待ってからもう一度押してください。";
        }
        return;
    }

    if (aiButton && aiButton.disabled) {
        return;
    }

    if (aiButton) {
        aiButton.disabled = true;
    }

    if (aiResultEl) {
        aiResultEl.innerHTML = "⏳ AI解析中...";
    }

    if (aiKubunEl) {
        aiKubunEl.innerHTML = "";
    }

    try {
        const predictions = await model.classify(preview);
        if (!predictions || predictions.length === 0) {
            if (aiResultEl) {
                aiResultEl.innerHTML = "判定できませんでした。別の角度や明るい場所で試してください。";
            }
            return;
        }

        const itemMap = {
            "beer can": "アルミ缶",
            "aluminum can": "アルミ缶",
            "soda can": "アルミ缶",
            "drink can": "アルミ缶",
            "oil filter": "アルミ缶",
            "fuel filter": "アルミ缶",
            "air filter": "アルミ缶",
            "cartridge": "アルミ缶",
            "metal cylinder": "アルミ缶",
            "cylinder": "アルミ缶",
            "measuring cup": "アルミ缶",
            "beaker": "アルミ缶",
            "tin can": "スチール缶",
            "steel can": "スチール缶",
            "metal can": "スチール缶",
            "water bottle": "ペットボトル",
            "plastic bottle": "ペットボトル",
            "sports bottle": "ペットボトル",
            "drink bottle": "ペットボトル",
            "water jug": "ペットボトル",
            "jug": "ペットボトル",
            "pitcher": "ペットボトル",
            "carafe": "ペットボトル",
            "thermos": "ペットボトル",
            "vacuum bottle": "ペットボトル",
            "flask": "ペットボトル",
            "beer bottle": "びん",
            "wine bottle": "びん",
            "medicine bottle": "びん",
            "perfume bottle": "びん",
            "glass bottle": "びん",
            "milk bottle": "びん",
            "juice bottle": "びん",
            "jar": "びん",
            "glass jar": "びん",
            "newspaper": "新聞紙",
            "magazine": "雑誌",
            "comic book": "雑誌",
            "book": "本",
            "textbook": "本",
            "notebook": "本",
            "envelope": "紙類",
            "document": "紙類",
            "folder": "紙類",
            "paper bag": "紙袋",
            "cardboard": "段ボール",
            "carton": "紙パック",
            "plastic container": "プラ容器",
            "food container": "プラ容器",
            "storage container": "プラ容器",
            "plastic tray": "食品トレー",
            "food tray": "食品トレー",
            "plastic cup": "プラカップ",
            "plastic lid": "プラふた",
            "plastic wrap": "ラップ",
            "coffee mug": "マグカップ",
            "mug": "マグカップ",
            "cup": "コップ",
            "drinking glass": "コップ",
            "glass": "ガラスコップ",
            "wine glass": "ワイングラス",
            "television": "テレビ",
            "radio": "ラジオ",
            "speaker": "スピーカー",
            "headphone": "ヘッドホン",
            "earphone": "イヤホン",
            "laptop": "ノートパソコン",
            "computer": "パソコン",
            "desktop computer": "パソコン",
            "monitor": "モニター",
            "display": "モニター",
            "screen": "モニター",
            "printer": "プリンター",
            "keyboard": "キーボード",
            "mouse": "マウス",
            "scanner": "スキャナー",
            "cellular telephone": "携帯電話",
            "mobile phone": "携帯電話",
            "smartphone": "スマートフォン",
            "telephone": "電話機",
            "camera": "カメラ",
            "digital camera": "カメラ",
            "frying pan": "フライパン",
            "pan": "フライパン",
            "pot": "鍋",
            "saucepan": "鍋",
            "kettle": "やかん",
            "teapot": "急須",
            "tray": "トレー",
            "cutting board": "まな板",
            "chair": "椅子",
            "office chair": "椅子",
            "table": "テーブル",
            "desk": "机",
            "cabinet": "収納棚",
            "shelf": "棚",
            "bookcase": "本棚",
            "drawer": "引き出し",
            "umbrella": "傘",
            "backpack": "リュック",
            "handbag": "バッグ",
            "wallet": "財布",
            "suitcase": "スーツケース",
            "basket": "かご",
            "box": "箱",
            "clock": "時計",
            "watch": "腕時計",
            "mirror": "鏡",
            "toy": "おもちゃ"
        };

        const result = predictions[0].className.split(",")[0].trim();
        let finalResult = result;
        const topLabels = predictions.map(p => p.className.toLowerCase());

        if (
            topLabels.some(label =>
                label.includes("beer can") ||
                label.includes("aluminum can") ||
                label.includes("soda can") ||
                label.includes("drink can") ||
                label.includes("oil filter") ||
                label.includes("fuel filter") ||
                label.includes("air filter") ||
                label.includes("measuring cup")
            )
        ) {
            finalResult = "beer can";
        } else if (
            topLabels.some(label =>
                label.includes("water bottle") ||
                label.includes("plastic bottle") ||
                label.includes("sports bottle") ||
                label.includes("drink bottle")
            )
        ) {
            finalResult = "water bottle";
        } else if (
            topLabels.some(label =>
                label.includes("beer bottle") ||
                label.includes("wine bottle") ||
                label.includes("glass bottle")
            )
        ) {
            finalResult = "beer bottle";
        }

        const jpName = itemMap[finalResult] || finalResult;

        if (aiResultEl) {
            aiResultEl.innerHTML = "AI判定：" + jpName;
        }

        const exact = garbageData.find(item => normalizeText(item.name) === normalizeText(jpName));

        if (exact) {
            let top5Html = "<h3>🔍 AI候補</h3>";
            const displayedNames = [];

            predictions.forEach((p) => {
                const enName = p.className.split(",")[0].trim();
                const jpCandidate = itemMap[enName] || enName;

                if (displayedNames.includes(jpCandidate)) {
                    return;
                }

                displayedNames.push(jpCandidate);
                const rank = displayedNames.length;
                const percent = Math.round(p.probability * 100);
                const escapedCandidate = escapeHtml(jpCandidate);

                top5Html += `
<button
  type="button"
  class="aiCandidateBtn"
  onclick="selectAIItem('${escapedCandidate}')">
  ${rank}位：
  ${escapedCandidate}
  (${percent}%)
</button><br>
`;
            });

            if (aiKubunEl) {
                aiKubunEl.innerHTML = `
      <div class="aiRecommend">
        <h3>✅ AIおすすめ</h3>
        <p><b>品目：</b>${formatDisplayText(exact.name)}</p>
        <p><b>区分：</b>${formatDisplayText(exact.kubun)}</p>
        <p><b>出し方：</b>${formatDisplayText(exact.method)}</p>
        <hr>
        ${top5Html}
      </div>
    `;
            }

            if (aiResultEl) {
                aiResultEl.scrollIntoView({
                    behavior: "smooth"
                });
            }
        } else if (aiKubunEl) {
            aiKubunEl.innerHTML = "";
        }

        const searchBox = document.getElementById("searchBox");
        if (searchBox) {
            searchBox.value = jpName;
            updateClearSearchButton();
            performSearch();
        }

        clearTimeout(historySaveTimer);
        recordSearchHistory(exact ? exact.name : jpName);
    } catch (err) {
        console.error("AI判定エラー:", err);
        if (aiResultEl) {
            aiResultEl.innerHTML = !navigator.onLine && !model
                ? getOfflineAiGuideMessage()
                : "AI判定中にエラーが発生しました。もう一度お試しください。";
        }
    } finally {
        if (aiButton) {
            aiButton.disabled = false;
        }
    }
}

function selectAIItem(name) {
    const searchBox = document.getElementById("searchBox");
    if (!searchBox) return;

    searchBox.value = name;
    updateClearSearchButton();
    performSearch();
    recordSearchHistory(name);
}

// --------------------
// 初期化・イベント登録
// --------------------
document.addEventListener("DOMContentLoaded", async () => {
    searchHistory = loadSearchHistory();
    updateHistory();
    updateClearSearchButton();
    updateGoTopButtonVisibility();

    window.addEventListener("scroll", updateGoTopButtonVisibility, { passive: true });

    const searchBoxEl = document.getElementById("searchBox");
    if (searchBoxEl) {
        searchBoxEl.addEventListener("input", () => {
            updateClearSearchButton();
            performSearch();

            clearTimeout(historySaveTimer);
            historySaveTimer = setTimeout(() => {
                if (!isResettingScreen) {
                    recordSearchHistory(searchBoxEl.value);
                }
            }, 800);
        });

        searchBoxEl.addEventListener("blur", () => {
            clearTimeout(historySaveTimer);
            if (isResettingScreen) return;
            recordSearchHistory(searchBoxEl.value);
        });
    }

    document.querySelectorAll("[data-kana]").forEach((btn) => {
        btn.addEventListener("click", () => {
            filterByKana(btn.dataset.kana, btn);
        });
    });

    const cameraInput = document.getElementById("cameraInput");
    const preview = document.getElementById("preview");

    if (cameraInput && preview) {
        cameraInput.addEventListener("change", (e) => {
            const file = e.target.files && e.target.files[0];
            if (!file) return;

            if (preview.dataset.objectUrl) {
                URL.revokeObjectURL(preview.dataset.objectUrl);
            }

            const objectUrl = URL.createObjectURL(file);
            preview.dataset.objectUrl = objectUrl;
            preview.src = objectUrl;
            preview.style.display = "block";

            const aiResultEl = document.getElementById("aiResult");
            if (aiResultEl) {
                if (model) {
                    aiResultEl.innerHTML = "写真を読み込みました。「AI判定」を押してください";
                } else if (!navigator.onLine) {
                    showOfflineAiNotice(aiResultEl);
                } else {
                    aiResultEl.innerHTML = "AIモデル読込中...";
                }
            }

            const aiKubunEl = document.getElementById("aiKubun");
            if (aiKubunEl) {
                aiKubunEl.innerHTML = "";
            }
        });
    }

    window.addEventListener("online", () => {
        if (!model) {
            loadModel();
        }
    });

    await loadGarbageData();
    loadModel();
});
