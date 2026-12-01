const facebookHosts = new Set(['facebook.com', 'www.facebook.com', 'm.facebook.com', 'web.facebook.com', 'mbasic.facebook.com']);
const shortHosts = new Set(['fb.watch', 'www.fb.watch']);
const idPattern = /^(?:\d{1,30}|pfbid[A-Za-z0-9]{1,130})$/u;

function parseFacebookUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    return facebookHosts.has(url.hostname) || shortHosts.has(url.hostname) ? url : null;
  } catch {
    return null;
  }
}

export function directFacebookUrl(value) {
  const url = parseFacebookUrl(value);
  if (!url || !facebookHosts.has(url.hostname)) return null;
  const path = url.pathname.replace(/\/+$/u, '');
  const watchId = url.searchParams.get('v') || url.searchParams.get('video_id');
  const reel = path.match(/^\/reel\/(\d{1,30})$/u);
  if (reel) return `https://www.facebook.com/watch/?v=${reel[1]}`;
  if (/^\/(?:watch(?:\/live)?|video(?:\/video)?\.php|video\/embed)$/u.test(path) && idPattern.test(watchId || '')) {
    return `https://www.facebook.com/watch/?v=${watchId}`;
  }
  const parts = path.split('/').slice(1);
  const id = parts.at(-1);
  if (idPattern.test(id || '') && (
    /^\/[\w.-]+\/(?:videos|posts)(?:\/[\w.-]+)?\/[\w]+$/u.test(path)
    || /^\/groups\/[\w.-]+\/(?:posts|permalink)\/[\w]+$/u.test(path)
  )) return `https://www.facebook.com${path}/`;

  if (/^\/(?:story|permalink)\.php$/u.test(path)) {
    const story = url.searchParams.get('story_fbid');
    const owner = url.searchParams.get('id');
    if (idPattern.test(story || '') && /^\d{1,30}$/u.test(owner || '')) {
      return `https://www.facebook.com${path}?story_fbid=${story}&id=${owner}`;
    }
  }
  return null;
}

// A Share link can redirect to story.php even when the same post has a public post page.
export function facebookPostUrl(sourceUrl) {
  const direct = directFacebookUrl(sourceUrl);
  if (!direct) return null;
  const url = new URL(direct);
  if (url.pathname !== '/story.php' && url.pathname !== '/permalink.php') return null;
  const owner = url.searchParams.get('id');
  const post = url.searchParams.get('story_fbid');
  return `https://www.facebook.com/${owner}/posts/${post}/`;
}

function isShareUrl(url) {
  return shortHosts.has(url.hostname)
    ? /^\/[\w-]+\/?$/u.test(url.pathname)
    : /^\/share\/(?:[rvp]\/)?[\w-]+\/?$/u.test(url.pathname);
}

export async function resolveFacebookUrl(value, request = fetch) {
  let url = parseFacebookUrl(value);
  for (let redirects = 0; url && redirects <= 5; redirects++) {
    const direct = directFacebookUrl(url.href);
    if (direct) return direct;
    if (!isShareUrl(url) || redirects === 5) break;
    const response = await request(`${url.origin}${url.pathname}`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(8000),
    });
    await response.body?.cancel();
    const location = response.headers.get('location');
    if (response.status < 300 || response.status >= 400 || !location) break;
    url = parseFacebookUrl(new URL(location, url).href);
  }
  return null;
}
