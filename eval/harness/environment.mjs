export function siteBlock(page) {
  if (!page) return null;
  const { url = '', title = '', text = '', errorText = '', status = null, challenge = false, requestedUrl = '' } = page;
  let sameDocument = false;
  try { sameDocument = !!requestedUrl && new URL(url).href === new URL(requestedUrl).href; } catch {}
  const readableResponse = sameDocument && status >= 200 && status < 300 && /^https?:/.test(url) && text.trim().length > 0 && !/无法访问此网站|This site can.t be reached/i.test(title);
  const combined = `${title}\n${text}`;
  const isTurnstile = (challenge || status === 403 || /cloudflare|turnstile|ray id/i.test(text))
    && /performing security verification|verify you are human|just a moment|checking (?:if the site connection is secure|your browser)|人机验证|安全验证/i.test(combined)
    && text.length < 4000;
  const isForbidden = (status === 403 || /^403\b|forbidden/i.test(title.trim()))
    && !readableResponse
    && text.length < 3000
    && /403\b|forbidden|access denied|request (?:was )?blocked|permission to access|访问.*拒绝|拒绝访问/i.test(combined);
  const isServerError = status >= 500 && status < 600
    && !readableResponse
    && text.length < 3000;
  let kind = null;

  if (!readableResponse && /^net::ERR_(CONNECTION_(CLOSED|REFUSED|RESET|TIMED_OUT)|NAME_NOT_RESOLVED|TIMED_OUT|INTERNET_DISCONNECTED|EMPTY_RESPONSE|SSL_|CERT_)/.test(errorText)
      || (url.startsWith('chrome-error:') || /无法访问此网站|This site can.t be reached/i.test(title)) && /ERR_(CONNECTION|NAME_NOT_RESOLVED|TIMED_OUT|INTERNET_DISCONNECTED|EMPTY_RESPONSE)/.test(text)) kind = 'connection';
  else if (status === 429 || /^https?:\/\/news\.ycombinator\.com\//.test(url) && text.length < 3000 && /^Sorry(?:[.!\s]|$)/.test(text.trim())) kind = 'rate_limit';
  else if (isTurnstile) kind = 'captcha';
  else if (isForbidden || (status === 402 || status == null && !title && text.length < 1000) && /^If you are a reader experiencing an access issue,/i.test(text)) kind = 'refused';
  else if (isServerError) kind = 'server_error';

  if (!kind) return null;

  return { kind, evidence: [{ url, title, status, errorText, text: text.slice(0, 1000), challenge }] };
}

export function environmentFailure(tr) {
  if (tr?.environment?.evidence?.length || tr?.environment?.kind) return tr.environment;
  const observed = tr?.site_observations?.at(-1);

  return siteBlock(observed ?? (tr?.final_page ? { ...tr.final_page, text: tr.final_page_text ?? '' } : null));
}
