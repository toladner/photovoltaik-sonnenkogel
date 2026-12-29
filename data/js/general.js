// init statusManager
const statusManager = {maxId: 0, currId: 0, queuedIds: {}}

function updateStatus(msg, id = statusManager.maxId + 1) {
    // save status
    statusManager.queuedIds[id] = msg
    statusManager.currId = id;
    statusManager.maxId = Math.max(id, statusManager.maxId)

    // display status (as text, messages may contain server responses)
    const isError = msg.includes('ERROR')
    const element = document.createElement('span')
    element.className = isError ? 'text-danger' : 'text-secondary'
    element.textContent = `${msg}\u2003`
    if (!isError) {
        element.insertAdjacentHTML('beforeend', "<div class=\"spinner-grow spinner-grow-sm\" role=\"status\"><span class=\"visually-hidden\">Loading...</span></div>")
    }
    document.getElementById('status').replaceChildren(element)

    return id
}

function deleteStatus(id) {
    // delete id
    delete statusManager.queuedIds[id]

    // check if status needs to be updated
    if (id === statusManager.currId) {
        const ids = Object.keys(statusManager.queuedIds);
        if (ids.length === 0) {
            // reset status
            statusManager.currId = 0;
            document.getElementById('status').innerText = ""
        } else {
            const nextId = parseInt(ids[ids.length - 1])
            updateStatus(statusManager.queuedIds[nextId], nextId)
        }
    }
}

function logSection(text) {
    console.log(`----\n${text}`)
}

function getDay(deltaDay = 0, format = 'iso', today = new Date()) {

    // compute other day
    const otherDay = new Date(today);
    otherDay.setDate(today.getDate() + deltaDay);

    // return formatted date
    return formatDate(otherDay, format)
}

function formatDate(date, format = "iso") {
    switch (format) {
        case "month-day":
            return date.toLocaleDateString('de-AT', {month: 'short', day: '2-digit', year: "2-digit"})
        default: // "iso"
            // use local time; toISOString() is in UTC and can return the previous day
            return [
                date.getFullYear(),
                String(date.getMonth() + 1).padStart(2, '0'),
                String(date.getDate()).padStart(2, '0')
            ].join('-');
    }
}

function parseDate(date) {
    // 'YYYY-MM-DD' alone would be parsed as UTC, enforce local time
    return new Date(/^\d{4}-\d{2}-\d{2}$/.test(date) ? `${date}T00:00` : date)
}

function getEndOfDate(date) {
    date.setHours(23, 59, 59, 999);
    return date
}

function getDayArray(dateFrom, dateTo) {
    // returns all days (iso) between given dates, without future days
    const lastDay = [formatDate(parseDate(dateTo)), getDay(0)].sort()[0]
    const dayArray = [];
    const dateCurrent = parseDate(dateFrom)
    // noon is safe from daylight saving time shifts
    dateCurrent.setHours(12, 0, 0, 0)
    while (formatDate(dateCurrent) <= lastDay) {
        dayArray.push(formatDate(dateCurrent))
        dateCurrent.setDate(dateCurrent.getDate() + 1);
    }
    return dayArray
}

async function sleep(ms) {
    await new Promise(r => setTimeout(r, ms));
}

function debounce(fn, ms) {
    let timeout;
    return (...args) => {
        clearTimeout(timeout)
        timeout = setTimeout(() => fn(...args), ms)
    }
}

function limitConcurrency(fn, maxActive) {
    // at most maxActive calls of fn run at the same time, others are queued
    let active = 0;
    const queue = [];
    return async (...args) => {
        if (active >= maxActive) {
            // the finishing call hands over its slot
            await new Promise(resolve => queue.push(resolve))
        } else {
            active++;
        }
        try {
            return await fn(...args)
        } finally {
            if (queue.length > 0) {
                queue.shift()()
            } else {
                active--;
            }
        }
    }
}

const promiseCache = new Map();

function cached(key, load) {
    // concurrent requests share the same promise
    if (!promiseCache.has(key)) {
        const promise = load()
        promiseCache.set(key, promise)
        // forget failures such that they can be requested again
        promise.catch(() => promiseCache.delete(key))
    }
    return promiseCache.get(key)
}

async function retry(fn, tries = 3) {
    for (let i = 0; ; i++) {
        try {
            return await fn()
        } catch (error) {
            if (i >= Math.min(tries, error.maxTries ?? tries)) {
                throw error
            }
            console.log(`[RETRY] ${error.message}, tries=${tries - i}`)
            // wait 0.5s, 1s, 2s, ..
            await sleep(500 * 2 ** i)
        }
    }
}

async function fetchOk(url, params = {}, timeout = 20000) {
    // abort if the server does not start to answer in time
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error(`Timeout for '${url}'`)), timeout)
    let response;
    try {
        response = await fetch(url, {...params, signal: controller.signal})
    } finally {
        clearTimeout(timer)
    }
    if (!response.ok) {
        const error = new Error(`HTTP ${response.status} for '${url}'`)
        // retrying does not help for client errors, except timeouts and rate limits
        if (response.status >= 400 && response.status < 500 && ![408, 429].includes(response.status)) {
            error.maxTries = 0
        }
        throw error
    }
    return response
}

async function fetchRetry(url, params = {}, tries = 3, timeout = undefined) {
    return await retry(() => fetchOk(url, params, timeout), tries)
}

// data of past days does not change anymore, keep it in the browser across visits
const STORAGE_NAME = 'photovoltaik-v1'

async function loadStored(key) {
    try {
        const response = await (await caches.open(STORAGE_NAME)).match(`./stored/${key}`)
        return response ? await response.text() : null
    } catch (error) {
        // storage is optional, e.g., not available in private windows
        return null
    }
}

async function saveStored(key, text) {
    try {
        await (await caches.open(STORAGE_NAME)).put(`./stored/${key}`, new Response(text))
    } catch (error) {
        console.log(`[STORAGE] Unable to store ${key}: ${error.message}`)
    }
}
