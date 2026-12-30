export type BookmarkletShippingType = "free" | "full_prime" | "paid" | "pickup" | "varies";

export interface ImportedDealPayload {
  url: string;
  title: string;
  image_url?: string | null;
  current_price?: number | null;
  original_price?: number | null;
  pix_price?: number | null;
  installment_price?: number | null;
  installment_count?: number | null;
  installment_interest_free?: boolean | null;
  shipping_type?: BookmarkletShippingType | null;
  shipping_cost?: number | null;
  pickup_available?: boolean;
  shipping_info?: string | null;
}

export function parseBrlNumber(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const cleaned = String(raw).replace(/[^\d.,]/g, "").trim();
  if (!cleaned) return null;
  let normalized: string;
  if (cleaned.includes(",") && cleaned.lastIndexOf(",") > cleaned.lastIndexOf(".")) {
    normalized = cleaned.replace(/\./g, "").replace(",", ".");
  } else if (cleaned.includes(",") && !cleaned.includes(".")) {
    normalized = cleaned.replace(",", ".");
  } else if (cleaned.includes(".")) {
    const parts = cleaned.split(".");
    normalized = parts.length === 2 && parts[1].length === 3 ? cleaned.replace(".", "") : cleaned;
  } else {
    normalized = cleaned;
  }
  const num = Number(normalized);
  return Number.isFinite(num) && num > 0 ? Number(num.toFixed(2)) : null;
}

/**
 * Pure extractor for Brazilian e-commerce buybox text (used in unit tests and mirrored by the browser bookmarklet).
 */
export function extractStructuredSignalsFromText(input: {
  url: string;
  title: string;
  imageUrl?: string | null;
  buyboxText: string;
  shippingText?: string | null;
  currentPriceHint?: number | null;
  originalPriceHint?: number | null;
}): ImportedDealPayload {
  const text = String(input.buyboxText || "");
  const shipText = String(input.shippingText || text);

  // 1. PIX price detection ("R$ 1.829,00 no Pix", "à vista no PIX R$ 69,90", "PIX: R$ 69,90")
  let pixPrice: number | null = null;
  const pixAfter = text.match(/R\$\s*([\d.]+(?:,\d{1,2})?)\s*(?:[aà]\s+vista\s+)?(?:no|via|com)\s+pix/i);
  const pixBefore = text.match(/(?:no\s+)?pix(?:\s+[aà]\s+vista)?\s*:?\s*R\$\s*([\d.]+(?:,\d{1,2})?)/i);
  if (pixAfter?.[1]) pixPrice = parseBrlNumber(pixAfter[1]);
  else if (pixBefore?.[1]) pixPrice = parseBrlNumber(pixBefore[1]);

  // 2. Installments detection ("em até 10x de R$ 91,90 sem juros", "12x R$ 62,76")
  let installmentCount: number | null = null;
  let installmentPrice: number | null = null;
  let installmentInterestFree: boolean | null = null;
  const instMatch = text.match(
    /(?:em\s+)?(?:at[ée]\s+)?(\d{1,2})\s*x\s*(?:de\s*)?R\$\s*([\d.]+(?:,\d{1,2})?)([^\n]{0,30})/i
  );
  if (instMatch) {
    const qty = Number(instMatch[1]);
    const monthly = parseBrlNumber(instMatch[2]);
    if (qty > 1 && qty <= 36 && monthly) {
      installmentCount = qty;
      installmentPrice = Number((monthly * qty).toFixed(2));
      const tail = (instMatch[3] || "").toLowerCase();
      if (/sem\s+juros|s\/\s*juros/.test(tail)) {
        installmentInterestFree = true;
      } else if (/com\s+juros|c\/\s*juros/.test(tail)) {
        installmentInterestFree = false;
      }
    }
  }

  // 3. Struck-through / list price fallback ("De R$ 1.199,00")
  let originalPrice = input.originalPriceHint && input.originalPriceHint > 0 ? input.originalPriceHint : null;
  if (!originalPrice) {
    const deMatch = text.match(/\bde\s*:?\s*R\$\s*([\d.]+(?:,\d{1,2})?)/i);
    if (deMatch?.[1]) originalPrice = parseBrlNumber(deMatch[1]);
  }

  const currentPrice =
    input.currentPriceHint && input.currentPriceHint > 0
      ? input.currentPriceHint
      : pixPrice ?? installmentPrice ?? null;

  if (originalPrice && currentPrice && originalPrice <= currentPrice) {
    originalPrice = null;
  }
  if (installmentInterestFree === null && installmentPrice && currentPrice) {
    installmentInterestFree = installmentPrice <= currentPrice * 1.015;
  }

  // 4. Shipping type, paid cost (exact for user's logged-in CEP), and pickup availability
  const shipLower = shipText.toLowerCase();
  const pickupAvailable = /retir(?:ar|e|ada)|ag[êe]ncia\s+mercado\s+livre|ponto\s+de\s+coleta|retira\s+na\s+loja/i.test(
    shipLower
  );
  const isFullOrPrime = /\bfull\b|amazon\s+prime|\bprime\b.*gr[áa]tis|enviado\s+pelo\s+full/i.test(shipLower);
  const isFree = /frete\s+gr[áa]tis|entrega\s+gr[áa]tis|chegar[áa]\s+gr[áa]tis|envio\s+gr[áa]tis/i.test(shipLower);
  const conditionalFree = /gr[áa]tis\s+(?:acima\s+de|em\s+pedidos|com\s+(?:amazon\s+)?prime|no\s+prime|assinando)/i.test(
    shipLower
  );

  let shippingCost: number | null = null;
  const paidShipMatch = shipText.match(
    /(?:frete|entrega|envio)[^\nR$]{0,28}R\$\s*([\d.]+(?:,\d{1,2})?)/i
  );
  if (paidShipMatch?.[1]) {
    shippingCost = parseBrlNumber(paidShipMatch[1]);
  }

  let shippingType: BookmarkletShippingType | null = null;
  if (shippingCost !== null && shippingCost > 0 && (!isFree || conditionalFree)) {
    shippingType = "paid";
  } else if (isFullOrPrime && (isFree || shippingCost === null)) {
    shippingType = "full_prime";
  } else if (isFree) {
    shippingType = "free";
  } else if (shippingCost !== null && shippingCost > 0) {
    shippingType = "paid";
  } else if (pickupAvailable) {
    shippingType = "pickup";
  }

  return {
    url: input.url,
    title: input.title.trim().slice(0, 140),
    image_url: input.imageUrl || null,
    current_price: currentPrice,
    original_price: originalPrice,
    pix_price: pixPrice,
    installment_price: installmentPrice,
    installment_count: installmentCount,
    installment_interest_free: installmentInterestFree,
    shipping_type: shippingType,
    shipping_cost: shippingType === "paid" ? shippingCost : null,
    pickup_available: pickupAvailable,
    shipping_info: null,
  };
}

export function encodeImportedDealBase64Url(payload: ImportedDealPayload): string {
  const json = JSON.stringify(payload);
  const bytes = new TextEncoder().encode(json);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function decodeImportedDealBase64Url(token: string): ImportedDealPayload | null {
  try {
    const padLen = (4 - (token.length % 4)) % 4;
    const b64 = token.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat(padLen);
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const json = new TextDecoder().decode(bytes);
    const parsed = JSON.parse(json) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.url !== "string" || !/^https?:\/\//i.test(obj.url)) return null;
    return {
      url: obj.url.slice(0, 1200),
      title: typeof obj.title === "string" ? obj.title.slice(0, 150) : "",
      image_url:
        typeof obj.image_url === "string" && /^https?:\/\//i.test(obj.image_url)
          ? obj.image_url.slice(0, 1200)
          : null,
      current_price: typeof obj.current_price === "number" && obj.current_price > 0 ? obj.current_price : null,
      original_price: typeof obj.original_price === "number" && obj.original_price > 0 ? obj.original_price : null,
      pix_price: typeof obj.pix_price === "number" && obj.pix_price > 0 ? obj.pix_price : null,
      installment_price:
        typeof obj.installment_price === "number" && obj.installment_price > 0 ? obj.installment_price : null,
      installment_count:
        typeof obj.installment_count === "number" && obj.installment_count > 1
          ? Math.round(obj.installment_count)
          : null,
      installment_interest_free:
        typeof obj.installment_interest_free === "boolean" ? obj.installment_interest_free : null,
      shipping_type:
        typeof obj.shipping_type === "string" &&
        ["free", "full_prime", "paid", "pickup", "varies"].includes(obj.shipping_type)
          ? (obj.shipping_type as BookmarkletShippingType)
          : null,
      shipping_cost: typeof obj.shipping_cost === "number" && obj.shipping_cost >= 0 ? obj.shipping_cost : null,
      pickup_available: Boolean(obj.pickup_available),
      shipping_info: typeof obj.shipping_info === "string" ? obj.shipping_info.slice(0, 120) : null,
    };
  } catch {
    return null;
  }
}

/**
 * Generates a self-contained, spec-compliant `javascript:` bookmarklet URI that runs
 * inside the user's logged-in browser tab on Brazilian e-commerce pages (Amazon BR,
 * Mercado Livre, KaBuM!, Magalu, Pichau, Terabyte, Shopee, OLX, etc.), extracts HD
 * thumbnails, PIX/installment/struck-through prices, exact CEP shipping cost, and
 * store/agency pickup availability, then opens MyCost with `?import_deal=<base64url>#achados`.
 *
 * Security: contains ZERO credentials/ADMIN_SECRET and makes ZERO cross-origin fetches
 * (100% immune to store `connect-src` CSP policies).
 */
export function buildBookmarkletHref(targetOrigin = "https://mycost.apps-6a2.workers.dev"): string {
  const cleanOrigin = targetOrigin.replace(/\/+$/, "");
  const script = `(function(){try{
var O=${JSON.stringify(cleanOrigin)};
var q=function(s,r){return(r||document).querySelector(s)};
var qa=function(s,r){return Array.prototype.slice.call((r||document).querySelectorAll(s))};
var tx=function(el){return el?(el.innerText||el.textContent||"").replace(/\\s+/g," ").trim():""};
var meta=function(k){var m=q('meta[property="'+k+'"],meta[name="'+k+'"]');return m&&m.content?m.content.trim():""};
var pn=function(raw){if(!raw)return null;var c=String(raw).replace(/[^\\d.,]/g,"").trim();if(!c)return null;var n;if(c.indexOf(",")>-1&&c.lastIndexOf(",")>c.lastIndexOf("."))n=c.replace(/\\./g,"").replace(",",".");else if(c.indexOf(",")>-1&&c.indexOf(".")===-1)n=c.replace(",",".");else if(c.indexOf(".")>-1){var p=c.split(".");n=p.length===2&&p[1].length===3?c.replace(".",""):c}else n=c;var v=Number(n);return isFinite(v)&&v>0?Math.round(v*100)/100:null};
var ldProd=null;
qa('script[type="application/ld+json"]').forEach(function(sc){if(ldProd)return;try{var j=JSON.parse(sc.textContent||"");var arr=Array.isArray(j)?j:(j["@graph"]||[j]);for(var i=0;i<arr.length;i++){var it=arr[i];if(it&&(it["@type"]==="Product"||(Array.isArray(it["@type"])&&it["@type"].indexOf("Product")>-1))){ldProd=it;break}}}catch(e){}});
var ldOff=ldProd&&ldProd.offers?(Array.isArray(ldProd.offers)?ldProd.offers[0]:ldProd.offers):null;
var h=location.hostname.toLowerCase();
var title=tx(q("#productTitle"))||tx(q("h1.ui-pdp-title"))||tx(q('h1[data-testid="heading-product-title"]'))||tx(q("h1"))||(ldProd&&ldProd.name)||meta("og:title")||document.title||"";
title=title.replace(/\\s*[|–-]\\s*(Amazon\\.com\\.br|Mercado Livre|KaBuM!?|Magalu|Magazine Luiza|Pichau|Terabyte|Shopee|OLX).*$/i,"").trim().slice(0,140);
var img="";
var li=q("#landingImage")||q("#imgBlkFront");
if(li){img=li.getAttribute("data-old-hires")||"";if(!img){var dyn=li.getAttribute("data-a-dynamic-image");if(dyn){try{var o=JSON.parse(dyn),best="",bw=0;Object.keys(o).forEach(function(u){var w=(o[u]&&o[u][0])||0;if(w>bw){bw=w;best=u}});img=best}catch(e){}}}if(!img)img=li.currentSrc||li.src||""}
if(!img){var mlImg=q("img.ui-pdp-gallery__figure__image")||q('img[data-testid="image-selected-thumbnail"]');if(mlImg)img=mlImg.getAttribute("data-zoom")||mlImg.currentSrc||mlImg.src||""}
if(!img&&ldProd&&ldProd.image){var im=Array.isArray(ldProd.image)?ldProd.image[0]:ldProd.image;img=typeof im==="string"?im:(im&&im.url)||""}
if(!img)img=meta("og:image")||meta("twitter:image")||"";
if(img&&img.indexOf("//")===0)img="https:"+img;
if(img&&!/^https?:\\/\\//i.test(img))img="";
var cur=null,orig=null;
if(h.indexOf("amazon.")>-1){
cur=pn(tx(q("#corePriceDisplay_desktop_feature_div .priceToPay .a-offscreen"))||tx(q("#corePrice_feature_div .a-price .a-offscreen"))||tx(q(".priceToPay .a-offscreen"))||tx(q("#priceblock_ourprice"))||tx(q("#priceblock_dealprice")));
orig=pn(tx(q("#corePriceDisplay_desktop_feature_div .basisPrice .a-offscreen"))||tx(q(".basisPrice .a-offscreen"))||tx(q("#corePrice_feature_div .a-text-price .a-offscreen")));
}else if(h.indexOf("mercadolivre.")>-1||h.indexOf("mercadolibre.")>-1){
var pf=q(".ui-pdp-price__second-line .andes-money-amount__fraction"),pc=q(".ui-pdp-price__second-line .andes-money-amount__cents"),pcs=tx(pc);
if(pf)cur=pn(tx(pf)+(pcs?","+pcs:""));
var ofr=q(".ui-pdp-price__original-value .andes-money-amount__fraction"),oc=q(".ui-pdp-price__original-value .andes-money-amount__cents"),ocs=tx(oc);
if(ofr)orig=pn(tx(ofr)+(ocs?","+ocs:""));
}else if(h.indexOf("magazineluiza.")>-1||h.indexOf("magalu.")>-1){
cur=pn(tx(q('[data-testid="price-value"]')));
orig=pn(tx(q('[data-testid="price-original"]')));
}else if(h.indexOf("kabum.")>-1){
cur=pn(tx(q('h4[class*="finalPrice"]'))||tx(q('[class*="finalPrice"]')));
orig=pn(tx(q('[class*="oldPrice"]')));
}
if(!cur&&ldOff)cur=pn(String(ldOff.price||ldOff.lowPrice||""));
if(!cur){var mp=q('[itemprop="price"]');if(mp)cur=pn(mp.getAttribute("content")||tx(mp))}
var buyEl=q("#corePriceDisplay_desktop_feature_div,#corePrice_feature_div,#desktop_buybox,#buybox,.ui-pdp-container__col,[data-testid='product-detail'],main")||document.body;
var shipEl=q("#mir-layout-DELIVERY_BLOCK,#deliveryBlockMessage,.ui-pdp-media--shipping,.ui-pdp-buybox__shipping,[data-testid='delivery-container'],[data-testid='shipping-item'],[class*='shipping'],[class*='frete']")||buyEl;
var bt=(tx(buyEl)+" "+tx(q("#desktop_buybox")||q(".ui-pdp-price")||q('[data-testid="installment"]'))).slice(0,4000);
var st=(tx(shipEl)+" "+tx(q("#pickUpPoint_feature_div")||q("[class*='pickup']")||q("[class*='retira']"))+" "+bt.slice(0,1200)).slice(0,2500);
var pix=null,m1=bt.match(/R\\$\\s*([\\d.]+(?:,\\d{1,2})?)\\s*(?:[a\\u00e0]\\s+vista\\s+)?(?:no|via|com)\\s+pix/i),m2=bt.match(/(?:no\\s+)?pix(?:\\s+[a\\u00e0]\\s+vista)?\\s*:?\\s*R\\$\\s*([\\d.]+(?:,\\d{1,2})?)/i);
if(m1&&m1[1])pix=pn(m1[1]);else if(m2&&m2[1])pix=pn(m2[1]);
var ic=null,ip=null,ifree=null,mi=bt.match(/(?:em\\s+)?(?:at[e\\u00e9]\\s+)?(\\d{1,2})\\s*x\\s*(?:de\\s*)?R\\$\\s*([\\d.]+(?:,\\d{1,2})?)([^\\n]{0,30})/i);
if(mi){var qty=Number(mi[1]),mo=pn(mi[2]);if(qty>1&&qty<=36&&mo){ic=qty;ip=Math.round(mo*qty*100)/100;var tail=(mi[3]||"").toLowerCase();if(/sem\\s+juros|s\\/\\s*juros/.test(tail))ifree=true;else if(/com\\s+juros|c\\/\\s*juros/.test(tail))ifree=false}}
if(!orig){var md=bt.match(/\\bde\\s*:?\\s*R\\$\\s*([\\d.]+(?:,\\d{1,2})?)/i);if(md&&md[1])orig=pn(md[1])}
if(!cur)cur=pix||ip;
if(orig&&cur&&orig<=cur)orig=null;
if(ifree===null&&ip&&cur)ifree=ip<=cur*1.015;
var sl=st.toLowerCase();
var pickup=/retir(?:ar|e|ada)|ag[e\\u00ea]ncia\\s+mercado\\s+livre|ponto\\s+de\\s+coleta|retira\\s+na\\s+loja|amazon\\s+hub|locker/i.test(sl);
var full=/\\bfull\\b|amazon\\s+prime|\\bprime\\b.*gr[a\\u00e1]tis|enviado\\s+pelo\\s+full/i.test(sl);
var free=/frete\\s+gr[a\\u00e1]tis|entrega\\s+gr[a\\u00e1]tis|chegar[a\\u00e1]\\s+gr[a\\u00e1]tis|envio\\s+gr[a\\u00e1]tis/i.test(sl);
var cfree=/gr[a\\u00e1]tis\\s+(?:acima\\s+de|em\\s+pedidos|com\\s+(?:amazon\\s+)?prime|no\\s+prime|assinando)/i.test(sl);
var scost=null,ms=st.match(/(?:frete|entrega|envio)[^\\nR$]{0,28}R\\$\\s*([\\d.]+(?:,\\d{1,2})?)/i);
if(ms&&ms[1])scost=pn(ms[1]);
var stype=null;
if(scost&&scost>0&&(!free||cfree))stype="paid";else if(full&&(free||scost===null))stype="full_prime";else if(free)stype="free";else if(scost&&scost>0)stype="paid";else if(pickup)stype="pickup";
var pay={url:location.href,title:title,image_url:img||null,current_price:cur,original_price:orig,pix_price:pix,installment_price:ip,installment_count:ic,installment_interest_free:ifree,shipping_type:stype,shipping_cost:stype==="paid"?scost:null,pickup_available:pickup};
var bytes=new TextEncoder().encode(JSON.stringify(pay)),bin="";
for(var k=0;k<bytes.length;k++)bin+=String.fromCharCode(bytes[k]);
var tok=btoa(bin).replace(/\\+/g,"-").replace(/\\//g,"_").replace(/=+$/,"");
var dest=O+"/?import_deal="+tok+"#achados";
if(!window.open(dest,"_blank"))location.href=dest;
}catch(e){alert("MyCost Bookmarklet: "+(e&&e.message?e.message:e))}})();`.replace(/\n+/g, "");
  return `javascript:${encodeURIComponent(script)}`;
}
