function getCredentials() {
    return cached('credentials', async () => {
        const statusId = updateStatus("Login..")
        try {
            // get encrypted credentials
            console.log("[CREDENTIALS] Retrieving..")
            const response = await fetchRetry('./data/credentials/credentials.encrypted');
            const encryptedCreds = await response.text();

            // read key
            console.log(`[CREDENTIALS] Decrypting..`)
            const params = new URLSearchParams(window.location.search);
            const key = params.get('pasteid');
            if (!key) {
                throw new Error("URL parameter 'pasteid' is missing")
            }

            // test encryption
            // const responsePlain = await fetchRetry('./js/data/credentials.raw');
            // const plainCreds = await responsePlain.text();
            // const encryptedTemp = await CryptoJS.AES.encrypt(plainCreds, key);
            // console.log(encryptedTemp.toString())

            // decrypt credentials
            const decryptedCreds = CryptoJS.AES.decrypt(encryptedCreds, key);
            return JSON.parse(decryptedCreds.toString(CryptoJS.enc.Utf8));
        } finally {
            deleteStatus(statusId)
        }
    })
}

function getSmileToken() {
    return cached('smileToken', async () => {
        const credentials = await getCredentials()

        console.log('[CREDENTIALS] Obtaining s-mile token..')
        const response = await fetchRetry(
            "https://neapi.hoymiles.com/iam/pub/0/auth/login",
            {
                headers: {'Content-Type': 'application/json;charset=UTF-8'},
                method: "POST", body: JSON.stringify({
                    user_name: credentials.smile.username,
                    password: credentials.smile.password
                })
            }
        )
        const json = await response.json()
        if (!json.data?.token) {
            throw new Error(`S-Miles login failed: ${json.message}`)
        }
        return json.data.token
    })
}
