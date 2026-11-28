import type { MetadataRoute } from 'next';
import { site } from '@/site.config';

// Written at build time, for the same reason as sitemap.ts.
export const dynamic = 'force-static';

export default function robots(): MetadataRoute.Robots {
  return {
    rules: { userAgent: '*', allow: '/' },
    sitemap: new URL('/sitemap.xml', site.url).toString(),
  };
}
