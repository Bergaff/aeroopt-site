const aliases = ["sales", "support", "edu", "business", "privacy", "legal"];

async function notify(env, address) {
    try {
        const response = await fetch(
            `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
            {method: "POST", redirect: "error", headers: {"Content-Type": "application/json"},
             body: JSON.stringify({chat_id: env.TELEGRAM_CHAT_ID, text: "Новое письмо на " + address})});
        if (!response.ok || !(await response.json()).ok) throw new Error();
    } catch {
        // Never log provider errors containing URLs, tokens or mail data.
        console.warn("Mail forwarded, Telegram notification failed");
    }
}

export default {
    async email(message, env, ctx) {
        const address = message.to.toLowerCase();
        if (!aliases.some(alias => address === alias + "@" + env.DOMAIN)) {
            message.setReject("Unknown recipient");
            return;
        }
        if (!env.FORWARD_TO || env.FORWARD_TO.toLowerCase().endsWith("@" + env.DOMAIN)) {
            throw new Error("Configure an external verified destination");
        }
        await message.forward(env.FORWARD_TO);
        if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
            ctx.waitUntil(notify(env, address));
        }
    }
};
