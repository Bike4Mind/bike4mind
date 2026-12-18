import { checkedText } from '../format';

export interface FooterProps {
  probesAsOf: string | null;
  probesTrigger: 'scheduled' | 'manual' | null;
  fileUrl(path: string): string;
}

export function Footer({ probesAsOf, probesTrigger, fileUrl }: FooterProps) {
  return (
    <footer className="su-footer">
      {probesAsOf && <p>{checkedText(probesAsOf, probesTrigger)}</p>}
      <nav aria-label="Feeds and data">
        <a href={fileUrl('feed.atom')} rel="alternate" type="application/atom+xml">
          Atom feed
        </a>
        <a href={fileUrl('feed.rss')} rel="alternate" type="application/rss+xml">
          RSS feed
        </a>
        <a href={fileUrl('summary.json')}>summary.json</a>
        <a href={fileUrl('status.json')}>status.json</a>
      </nav>
    </footer>
  );
}
