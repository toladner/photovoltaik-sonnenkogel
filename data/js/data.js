function prepareBalkonData(data) {
    return data.map(item => ({
        x: new Date(item.x),
        y: item.y
    })).sort((a, b) => a.x - b.x);
}

function getNearestBalkonData(cleanData, timestamp) {
    // expects data from prepareBalkonData
    // Return 0 if the data array is empty
    if (cleanData.length === 0) {
        return 0;
    }

    // Convert target timestamp to Date object
    const targetTime = new Date(timestamp);

    // Define the grace period (31 minutes in milliseconds)
    const gracePeriod = 31 * 60 * 1000;

    // Handle timestamps before earliest data point
    if (targetTime < cleanData[0].x) {
        const timeDiff = cleanData[0].x - targetTime;

        // If within grace period, return first value
        if (timeDiff <= gracePeriod) {
            return cleanData[0].y;
        } else {
            // If outside grace period, return 0
            return 0;
        }
    }

    // Handle timestamps after latest data point
    if (targetTime > cleanData[cleanData.length - 1].x) {
        const timeDiff = targetTime - cleanData[cleanData.length - 1].x;

        // If within grace period, return last value
        if (timeDiff <= gracePeriod) {
            return cleanData[cleanData.length - 1].y;
        } else {
            // If outside grace period, return 0
            return 0;
        }
    }

    // Find the two data points to interpolate between
    let beforeIndex = 0;
    for (let i = 0; i < cleanData.length - 1; i++) {
        if (targetTime >= cleanData[i].x && targetTime <= cleanData[i + 1].x) {
            beforeIndex = i;
            break;
        }
    }

    const before = cleanData[beforeIndex];
    const after = cleanData[beforeIndex + 1];

    // If exact match, return the exact value
    if (targetTime.getTime() === before.x.getTime()) {
        return before.y;
    }
    if (targetTime.getTime() === after.x.getTime()) {
        return after.y;
    }

    // Calculate time difference in milliseconds
    const timeDiff = after.x.getTime() - before.x.getTime();
    const targetDiff = targetTime.getTime() - before.x.getTime();

    // Calculate interpolation factor (0 to 1)
    const factor = targetDiff / timeDiff;

    // Perform linear interpolation
    const interpolatedValue = before.y + factor * (after.y - before.y);

    return interpolatedValue;
}

function getData(type, requestDay) {
    return cached(`${type} ${requestDay}`, () => loadData(type, requestDay))
}

async function loadData(type, requestDay) {
    switch (type) {
        case "balkon":
            return await retrieveDataBalkon(requestDay)

        case "einspeisung":
            // only count negative numbers
            return (await getData('bezug', requestDay))
                .map(data_i => ({x: data_i.x, y: Math.max(0, -data_i.y)}))

        case "bezugReal":
            // only count positive numbers
            return (await getData('bezug', requestDay))
                .map(data_i => ({x: data_i.x, y: Math.max(0, data_i.y)}))

        case "verbrauchReal": {
            // compute real verbrauch
            const [bezugData, dachData, balkonData] = await Promise.all(
                ['bezug', 'dach', 'balkon'].map(type_i => getData(type_i, requestDay))
            )
            const cleanBalkonData = prepareBalkonData(balkonData)
            return bezugData.map((data_i, i) => ({
                x: data_i.x,
                y: Math.max(0, dachData[i].y + getNearestBalkonData(cleanBalkonData, data_i.x) + data_i.y)
            }))
        }

        default: {
            // dach, bezug, verbrauch are retrieved together for the entire month
            const requestMonth = requestDay.substring(0, 7);
            const rawData = await cached(`month ${requestMonth}`, () => retrieveDataDach(requestMonth))
            return rawData[type][requestDay] ?? getDummyData(requestDay)
        }
    }
}

async function getDataOfDays(type, days) {
    // a failed day must not prevent the others from being shown, its data is null
    const results = await Promise.allSettled(days.map(day => getData(type, day)))
    return results.map((result, i) => {
        if (result.status === 'fulfilled') {
            return result.value
        }
        console.error(`[DATA] ${type} (${days[i]}) - ${result.reason.message}`)
        return null
    })
}

function getDummyData(requestDay) {
    return [{x: `${requestDay} 00:00`, y: 0}]
}

// limit parallel requests, a month requires one request per day
const fetchBalkon = limitConcurrency(async (requestDay, token) => await retry(async () => {
    const response = await fetchOk("https://neapi.hoymiles.com/pvm-report/api/0/station/report/select_power_by_station", {
        method: "POST",
        body: JSON.stringify({
            sid_list: [7446940],
            sid: 7446940,
            start_date: requestDay,
            end_date: requestDay,
            page: 1,
            page_size: 100
        }),
        headers: {
            "Content-type": "application/json; charset=UTF-8",
            "authorization": token
        }
    })
    const json = await response.json();
    // errors are also reported with http status 200, but without data
    if (!Array.isArray(json.data)) {
        throw new Error(`S-Miles returned no data for ${requestDay}: ${json.message}`)
    }
    return json.data[0]?.data_list ?? []
}), 4)

async function retrieveDataBalkon(requestDay) {
    // only available from 2024-12-16
    if (requestDay < '2024-12-16') {
        return getDummyData(requestDay)
    }

    const statusId = updateStatus(`Loading ${requestDay}..`)
    try {
        const dataList = await fetchBalkon(requestDay, await getSmileToken())
        if (dataList.length === 0) {
            return getDummyData(requestDay)
        }
        return dataList.map(element => ({
            x: `${requestDay} ${element.date}`,
            y: parseFloat(element.pv_power) || 0
        }))
    } finally {
        deleteStatus(statusId)
    }
}

async function retrieveDataDach(requestMonth) {
    // init
    const credentials = await getCredentials()
    const statusId = updateStatus(`Loading ${requestMonth}..`)

    try {
        // call dns
        const responseDNS = await fetchRetry("https://dns.loxonecloud.com/504F94A0FD08", {redirect: 'follow'})

        // fetch data from real url
        const url = `${responseDNS.url}stats/18cefec1-017c-47f3-ffffed57184a04d2.${requestMonth.replace('-', '')}.xml`
        const headers = new Headers({
            'Authorization': `Basic ${btoa(`${credentials.loxone.username}:${credentials.loxone.password}`)}`
        });
        const response = await fetchRetry(url, {headers: headers});
        const xmlText = await response.text()

        // init data struct
        const rawData = {dach: {}, verbrauch: {}, bezug: {}}

        // parse xml
        const parser = new DOMParser();
        const xmlDoc = parser.parseFromString(xmlText, "text/xml").children[0];

        // iterate through all entries
        for (let i = 0; i < xmlDoc.children.length; i++) {
            //read current entry
            const entry = xmlDoc.children[i];
            const T = entry.attributes["T"].nodeValue;
            const date = T.substring(0, 10)

            // init structure if necessary
            if (!(date in rawData["dach"])) {
                rawData["dach"][date] = [];
                rawData["verbrauch"][date] = [];
                rawData["bezug"][date] = [];
            }

            // append entry
            rawData["dach"][date].push({x: T, y: parseFloat(entry.attributes["V"].nodeValue) * 1000})
            rawData["verbrauch"][date].push({x: T, y: parseFloat(entry.attributes["V2"].nodeValue) * 1000})
            rawData["bezug"][date].push({x: T, y: parseFloat(entry.attributes["V3"].nodeValue) * 1000})
        }

        return rawData
    } finally {
        deleteStatus(statusId)
    }
}

async function getLastData(type) {
    const data = await getData(type, getDay(0));
    return data[data.length - 1]
}

function integrateData(data) {
    // init area
    let area = 0;

    // iterate over all data points
    let time = new Date(data[0]?.x).getTime()
    for (let i = 0; i < data.length - 1; i++) {
        const time1 = new Date(data[i + 1].x).getTime()

        // compute difference in hours
        const dx = (time1 - time) / (1000 * 60 * 60)

        // ignore data points with too large distances...
        if (dx <= 2) {
            // add area of trapezoid
            area += (data[i].y + data[i + 1].y) * dx / 2 / 1000
        }
        time = time1
    }

    return area
}
