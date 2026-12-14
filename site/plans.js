fetch("https://aeroopt-license-server.tgmg.workers.dev/v1/plans").then(r=>r.json()).then(data=>{
    if (data.subscription && data.portal && new URL(data.subscription).origin==="https://buy.stripe.com") {
        const link=document.getElementById("subscribe");
        link.href=data.subscription;
        link.hidden=false;
    }
}).catch(()=>{});
