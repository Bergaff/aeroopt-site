/* AeroOpt admin panel — vanilla JS, без зависимостей.
 *
 * Хранит admin token в sessionStorage (не localStorage, чтобы при
 * закрытии вкладки не оставалось; для production-уровня — нужен
 * более серьёзный механизм, но для MVP достаточно).
 */

// Прод-домен (когда настроите api.aeroopt.app в Cloudflare Workers):
const API_BASE = "https://aeroopt-license-server.tgmg.workers.dev";
// Кастомный домен (после настройки в Cloudflare Workers):
// const API_BASE = "https://api.aeroopt.app";
const STORAGE_KEY = "aeroopt.admin_token";

// =====================================================================
// Storage
// =====================================================================
function getToken() {
    return sessionStorage.getItem(STORAGE_KEY) || "";
}

function setToken(t) {
    if (t) sessionStorage.setItem(STORAGE_KEY, t);
    else sessionStorage.removeItem(STORAGE_KEY);
}

// =====================================================================
// HTTP
// =====================================================================
async function adminApi(method, path, body) {
    const token = getToken();
    // HTTP-заголовки принимают только Latin-1; кириллица/эмодзи в токене
    // роняют fetch с «non ISO-8859-1 code point».
    for (const ch of token) {
        if (ch.charCodeAt(0) > 255) {
            throw new Error("Токен содержит недопустимые символы (кириллица/эмодзи). " +
                "ADMIN_TOKEN должен состоять только из латинских букв, цифр и " +
                "стандартных знаков. Проверьте секрет ADMIN_TOKEN в Cloudflare.");
        }
    }
    const headers = {
        "X-Admin-Token": token,
    };
    const init = { method, headers };
    if (body) {
        headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(body);
    }
    const r = await fetch(API_BASE + path, init);
    let data;
    try {
        data = await r.json();
    } catch (e) {
        throw new Error(`Сервер вернул невалидный JSON (HTTP ${r.status})`);
    }
    if (!data.ok) {
        throw Object.assign(new Error(data.message || data.code || `HTTP ${r.status}`),
                            {status: r.status, code: data.code});
    }
    return data;
}

// =====================================================================
// Утилиты
// =====================================================================
function escapeHtml(s) {
    if (s == null) return "";
    return String(s)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function fmtDate(unix) {
    if (!unix) return "—";
    if (typeof unix === "string" && unix.includes("-") && !/^\d+$/.test(unix)) {
        return unix.slice(0, 10);
    }
    const n = Number(unix);
    if (!Number.isFinite(n) || n <= 0) return "—";
    const ms = n > 1e12 ? n : n * 1000;
    return new Date(ms).toISOString().slice(0, 10);
}

function fmtKey(k) {
    if (!k) return "—";
    return k.slice(0, 4) + "…" + k.slice(-4);
}

function shortKey(k) {
    return `<code style="font-size: 12px;">${escapeHtml(k)}</code>`;
}

function statusBadge(l) {
    if (l.revoked_at) {
        return '<span style="color: var(--accent); font-weight: 600;">REVOKED</span>';
    }
    if (l.expires_at && l.expires_at < Math.floor(Date.now() / 1000)) {
        return '<span style="color: var(--accent);">EXPIRED</span>';
    }
    return '<span style="color: #1A8a3a;">ACTIVE</span>';
}

// =====================================================================
// Login
// =====================================================================
function showLogin() {
    document.getElementById("login-section").style.display = "";
    document.getElementById("dashboard-section").style.display = "none";
    document.getElementById("admin-token").focus();
}

function showDashboard() {
    document.getElementById("login-section").style.display = "none";
    document.getElementById("dashboard-section").style.display = "";
}

function doLogin() {
    const input = document.getElementById("admin-token");
    const errBox = document.getElementById("login-error");
    const t = input.value.trim().replace(/\r/g, "");
    if (!t) {
        errBox.textContent = "Введите ADMIN_TOKEN.";
        errBox.style.display = "";
        return;
    }
    // HTTP-заголовок X-Admin-Token допускает только Latin-1 символы.
    for (const ch of t) {
        if (ch.charCodeAt(0) > 255) {
            errBox.textContent = "Токен содержит недопустимые символы (кириллица/эмодзи). " +
                "ADMIN_TOKEN должен состоять только из латинских букв, цифр и " +
                "стандартных знаков. Задайте такой секрет в Cloudflare (Worker → " +
                "Settings → Variables and Secrets → ADMIN_TOKEN) и войдите с ним.";
            errBox.style.display = "";
            return;
        }
    }
    setToken(t);
    errBox.style.display = "none";
    loadList(true).then(showDashboard).catch(e => {
        setToken("");
        errBox.textContent = `Ошибка: ${e.message}`;
        errBox.style.display = "";
    });
}

function doLogout() {
    setToken("");
    document.getElementById("admin-token").value = "";
    showLogin();
}

// =====================================================================
// Issue
// =====================================================================
async function submitIssue(e) {
    e.preventDefault();
    const email = document.getElementById("f-email").value.trim();
    const product = document.getElementById("f-product").value;
    const machinesVal = document.getElementById("f-machines").value;
    const daysVal = document.getElementById("f-days").value;
    const note = document.getElementById("f-note").value.trim();
    if (!email || !product) return;

    const body = { email, product };
    if (machinesVal) body.max_machines = parseInt(machinesVal);
    if (daysVal) body.expires_in_days = parseInt(daysVal);
    if (note) body.note = note;

    try {
        const data = await adminApi("POST", "/v1/admin/issue", body);
        const display = document.getElementById("issue-key-display");
        display.textContent = data.license_key;
        const meta = document.getElementById("issue-meta");
        meta.innerHTML = `
            Email: ${escapeHtml(data.email)}<br>
            Продукт: ${escapeHtml(data.product)}<br>
            Машин: ${data.max_machines ?? data.max_hwid_count}<br>
            Действует до: ${data.expires_at ? fmtDate(data.expires_at) : "бессрочно"}<br>
            Email статус: ${escapeHtml(data.email_status)}
        `;
        document.getElementById("issue-result").style.display = "";
        // Сброс формы
        document.getElementById("f-email").value = "";
        document.getElementById("f-note").value = "";
        // Обновить список
        loadList();
    } catch (e) {
        alert("Ошибка выдачи: " + e.message);
    }
}

// =====================================================================
// List
// =====================================================================
async function loadList(login = false) {
    const errBox = document.getElementById("list-error");
    errBox.style.display = "none";
    const params = new URLSearchParams();
    const emailF = document.getElementById("filter-email").value.trim();
    const productF = document.getElementById("filter-product").value;
    const activeF = document.getElementById("filter-active").checked;
    if (productF) params.set("product", productF);
    if (activeF) params.set("active_only", "1");
    const qs = params.toString() ? `?${params.toString()}` : "";
    try {
        const data = await adminApi("GET", `/v1/admin/list${qs}`);
        // /list authenticates the administrator even on pre-dashboard Workers.
        if (!Array.isArray(data.licenses)) throw new Error("Нет списка лицензий");
        const notice = document.getElementById("compat");
        let legacy = false;
        try {
            await refreshDashboard();
        } catch (error) {
            if (error.status !== 404 || error.code !== "not_found") throw error;
            legacy = true;
            notice.textContent = "Сервер лицензий устарел. Для статистики, срочных тарифов и Ed25519 запустите Setup_License_Server.bat из AeroOpt Site и обновите страницу.";
            const product = document.getElementById("f-product");
            for (const option of product.options) {
                option.disabled = ["personal_monthly", "personal_annual"].includes(option.value);
            }
            if (product.selectedOptions[0]?.disabled) product.value = "personal";
            updateTerm();
        }
        notice.hidden = !legacy;
        document.getElementById("dashboard-extras").hidden = legacy;
        const tbody = document.getElementById("licenses-tbody");
        const empty = document.getElementById("list-empty");
        const info = document.getElementById("list-info");
        tbody.innerHTML = "";
        // Фильтр по email — на клиенте (сервер не поддерживает)
        let filtered = data.licenses;
        if (emailF) {
            const lf = emailF.toLowerCase();
            filtered = filtered.filter(l => (l.email || "").toLowerCase().includes(lf));
        }
        info.textContent = `Показано ${filtered.length} из ${data.total} ключей.`;
        if (filtered.length === 0) {
            empty.style.display = "";
            return;
        }
        empty.style.display = "none";
        for (const l of filtered) {
            const tr = document.createElement("tr");
            const renew = !legacy && !l.automatic && !l.revoked_at && ['personal_monthly','personal_annual'].includes(l.product)
                ? `<a href="#" data-action="renew" data-expiry="${Number(l.expires_at)}" data-key="${escapeHtml(l.license_key)}">продлить</a> · ` : '';
            const actions = l.revoked_at
                ? `<a href="#" data-action="restore" data-key="${escapeHtml(l.license_key)}">восстановить</a>`
                : `<a href="#" data-action="revoke" data-key="${escapeHtml(l.license_key)}">отозвать</a>`;
            tr.innerHTML = `
                <td>${shortKey(l.license_key)}</td>
                <td>${escapeHtml(l.email)}</td>
                <td>${escapeHtml(l.product)}</td>
                <td>${statusBadge(l)}</td>
                <td>${l.active_machines || 0} / ${l.max_machines}</td>
                <td>${fmtDate(l.issued_at)}</td>
                <td>${l.expires_at ? fmtDate(l.expires_at) : "бессрочно"}</td>
                <td>${escapeHtml(l.note || "")}</td>
                <td>${renew}${actions} · <a href="#" data-action="note" data-key="${escapeHtml(l.license_key)}">прим.</a></td>
            `;
            tbody.appendChild(tr);
        }
        // Подключаем обработчики
        tbody.querySelectorAll("a[data-action]").forEach(a => {
            a.addEventListener("click", e => {
                e.preventDefault();
                const action = a.getAttribute("data-action");
                const key = a.getAttribute("data-key");
                handleAction(action, key, Number(a.dataset.expiry));
            });
        });
    } catch (e) {
        if (login) throw e;
        errBox.textContent = `Ошибка загрузки: ${e.message}`;
        errBox.style.display = "";
    }
}

async function handleAction(action, key, expiry) {
    if (action === "renew") {
        if (!confirm("Продлить этот ключ на один оплаченный период?")) return;
        try {
            await adminApi("POST", "/v1/admin/renew", {license_key:key, expected_expiry:expiry});
            loadList();
        } catch (e) { alert(e.message); }
        return;
    }
    if (action === "revoke") {
        const reason = prompt("Причина отзыва (необязательно):", "");
        if (reason === null) return;
        try {
            await adminApi("POST", "/v1/admin/revoke", { license_key: key, reason: reason || null });
            loadList();
        } catch (e) {
            alert("Ошибка: " + e.message);
        }
    } else if (action === "restore") {
        if (!confirm(`Снять отзыв с ключа ${key}?`)) return;
        try {
            await adminApi("POST", "/v1/admin/restore", { license_key: key });
            loadList();
        } catch (e) {
            alert("Ошибка: " + e.message);
        }
    } else if (action === "note") {
        const note = prompt("Примечание (внутреннее):", "");
        if (note === null) return;
        try {
            await adminApi("POST", "/v1/admin/set_note", { license_key: key, note });
            loadList();
        } catch (e) {
            alert("Ошибка: " + e.message);
        }
    }
}

// =====================================================================
// Init
// =====================================================================
document.addEventListener("DOMContentLoaded", () => {
    if (getToken()) {
        loadList(true).then(showDashboard).catch(() => {
            setToken("");
            showLogin();
        });
    } else {
        showLogin();
    }
    document.getElementById("login-btn").addEventListener("click", doLogin);
    document.getElementById("admin-token").addEventListener("keydown", e => {
        if (e.key === "Enter") doLogin();
    });
    document.getElementById("logout").addEventListener("click", e => {
        e.preventDefault();
        doLogout();
    });
    document.getElementById("issue-form").addEventListener("submit", submitIssue);
    document.getElementById("refresh-btn").addEventListener("click", e => {
        e.preventDefault();
        loadList();
    });
});

function updateTerm() {
    const field = document.getElementById("f-days");
    field.disabled = ["trial","personal_monthly","personal_annual"].includes(document.getElementById("f-product").value);
    if (field.disabled) field.value = "";
}
document.getElementById("f-product").addEventListener("change", updateTerm);
updateTerm();

async function refreshDashboard() {
    const data = await adminApi("GET", "/v1/admin/dashboard");
    const metrics = document.getElementById("metrics");
    metrics.className = "metrics";
    metrics.replaceChildren();
    for (const [label,value] of [["Пользователи",data.users],["Активные ключи",data.active_keys],
          ["За 30 дней","$"+(data.recent/100).toFixed(2)],["За всё время","$"+(data.total/100).toFixed(2)]]) {
        const card = document.createElement("div");
        const number = document.createElement("strong");
        number.textContent = value;
        card.append(number,label);
        metrics.append(card);
    }
    const catalog = document.getElementById("catalog");
    catalog.replaceChildren();
    const select = document.getElementById("f-product");
    for (const item of data.plans) {
        const option = Array.from(select.options).find(o => o.value === item.plan);
        option.disabled = !item.enabled;
        const form = document.createElement("form");
        form.className = "plan-editor";
        const label = document.createElement("strong");
        label.textContent = {personal_monthly:"Personal · месяц", personal_annual:"Personal · год",
            personal:"Personal Lifetime", pro:"Pro Lifetime", trial:"Trial", edu:"Student"}[item.plan]
            + (item.cents ? " · $"+item.cents/100 : "");
        option.textContent = label.textContent+" ("+item.machines+" ПК)";
        const enabled = document.createElement("input");
        enabled.type = "checkbox";
        enabled.checked = item.enabled;
        const toggle = document.createElement("label");
        toggle.append(enabled," Выдача");
        const count = document.createElement("input");
        Object.assign(count,{type:"number",min:1,max:10,value:item.machines,required:true,disabled:item.plan==="trial"});
        count.setAttribute("aria-label","Число компьютеров · "+item.plan);
        const save = document.createElement("button");
        save.textContent = "Сохранить";
        form.append(label,toggle,count," ПК",save);
        form.onsubmit = async event => {
            event.preventDefault();
            save.disabled = true;
            try {
                await adminApi("POST","/v1/admin/dashboard",{plan:item.plan,enabled:enabled.checked,machines:Number(count.value)});
                await refreshDashboard();
            } catch (error) { alert(error.message); }
            finally { save.disabled = false; }
        };
        catalog.append(form);
    }
    if (select.selectedOptions[0]?.disabled) select.value = Array.from(select.options).find(o=>!o.disabled)?.value || "";
    updateTerm();
}
