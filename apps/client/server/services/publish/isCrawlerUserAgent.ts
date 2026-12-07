/** Link-preview crawlers and indexers fetch every pasted URL automatically -
 *  merely PASTING your own link into Slack must not count as "someone saw it".
 *  Substring match on the UA, lowercased; the generic bot/crawler/spider tail
 *  catches the long tail of unfurlers. */
const CRAWLER_UA_RE =
  /slackbot|discordbot|twitterbot|facebookexternalhit|linkedinbot|whatsapp|telegrambot|skypeuripreview|googlebot|bingbot|applebot|duckduckbot|yandex|baiduspider|petalbot|bot\b|crawler|spider|preview/i;

export function isCrawlerUserAgent(userAgent: string | undefined): boolean {
  return !!userAgent && CRAWLER_UA_RE.test(userAgent);
}
