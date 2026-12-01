import type { MetadataRoute } from 'next';
import { site } from '@/site.config';

// A static export has no server to answer /sitemap.xml, so the file is written
// at build time. Without this line the build refuses the route.
export const dynamic = 'force-static';

/** Every page of the site. Add a page here when you add one under app/. */
const paths = ['/', '/how-it-works', '/privacy'];

export default function sitemap(): MetadataRoute.Sitemap {
  return paths.map((path) => ({ url: new URL(path, site.url).toString() }));
}
