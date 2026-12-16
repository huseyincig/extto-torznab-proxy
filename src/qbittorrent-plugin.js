const { normalizeBaseUrl } = require("./utils");

function renderQbittorrentPlugin({ publicBaseUrl, apiKey = "", appVersion = "1.1.1" }) {
  const base = normalizeBaseUrl(publicBaseUrl) || "http://127.0.0.1:8998";
  const cleanVersion = String(appVersion || "1.1.1").replace(/[\r\n]/g, "").trim() || "1.1.1";
  const safeBase = JSON.stringify(base);
  const safeKey = JSON.stringify(String(apiKey || ""));
  const safeVersion = JSON.stringify(cleanVersion);

  return `# VERSION: ${cleanVersion}
# AUTHORS: EXT Torznab Proxy (https://github.com/huseyincig/extto-torznab-proxy)
# LICENSING: MIT
#
# Auto-generated qBittorrent Search Engine plugin for your EXT Torznab Proxy instance.
# Install in qBittorrent: View -> Search Engine -> Search plugins... -> Install a new one -> Local file.

import datetime
import email.utils
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET

try:
    from novaprinter import prettyPrinter
except ImportError:
    def prettyPrinter(item):
        print(item)

try:
    from helpers import download_file
except ImportError:
    download_file = None


PROXY_URL = ${safeBase}
API_KEY = ${safeKey}
PLUGIN_VERSION = ${safeVersion}
TORZNAB_NS = "{http://torznab.com/schemas/2015/feed}"


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class extto_torznab_proxy(object):
    url = PROXY_URL
    name = "EXT Torznab Proxy"
    supported_categories = {
        "all": "",
        "movies": "2000",
        "tv": "5000",
        "anime": "5070",
    }

    def download_torrent(self, info):
        target = str(info or "").strip()
        if not target:
            return
        if target.lower().startswith("magnet:"):
            print("{} {}".format(target, target))
            return

        req = urllib.request.Request(
            target,
            headers={"User-Agent": "qBittorrent-EXT-Torznab-Plugin/{}".format(PLUGIN_VERSION)},
        )
        opener = urllib.request.build_opener(_NoRedirectHandler())
        location = ""
        try:
            with opener.open(req, timeout=120) as resp:
                location = resp.headers.get("Location") or resp.headers.get("location") or ""
        except urllib.error.HTTPError as err:
            if err.code in (301, 302, 303, 307, 308) and err.headers:
                location = err.headers.get("Location") or err.headers.get("location") or ""
            else:
                raise

        if location and location.lower().startswith("magnet:"):
            print("{} {}".format(location.strip(), target))
            return

        if download_file is not None:
            print(download_file(target))
        else:
            print("{} {}".format(location.strip() or target, target))

    def search(self, what, cat="all"):
        query = urllib.parse.unquote(str(what or "")).strip()
        if not query:
            return

        params = {
            "t": "search",
            "q": query,
            "limit": "100",
        }
        cat_id = self.supported_categories.get(cat, "")
        if cat_id:
            params["cat"] = cat_id
        if API_KEY:
            params["apikey"] = API_KEY

        request_url = "{}/api?{}".format(
            self.url.rstrip("/"),
            urllib.parse.urlencode(params),
        )
        req = urllib.request.Request(
            request_url,
            headers={"User-Agent": "qBittorrent-EXT-Torznab-Plugin/{}".format(PLUGIN_VERSION)},
        )

        with urllib.request.urlopen(req, timeout=120) as resp:
            xml_bytes = resp.read()

        root = ET.fromstring(xml_bytes)
        channel = root.find("channel")
        if channel is None:
            return

        for item in channel.findall("item"):
            title = (item.findtext("title") or "").strip()
            link = (item.findtext("link") or "").strip()
            comments = (item.findtext("comments") or "").strip()
            size_text = (item.findtext("size") or "0").strip()
            pub_date_raw = (item.findtext("pubDate") or "").strip()

            if not title or not link:
                continue

            seeders = -1
            peers = -1
            for attr in item.findall(TORZNAB_NS + "attr"):
                name = attr.attrib.get("name", "")
                val = attr.attrib.get("value", "")
                if name == "seeders":
                    try:
                        seeders = int(val)
                    except ValueError:
                        seeders = -1
                elif name == "peers":
                    try:
                        peers = int(val)
                    except ValueError:
                        peers = -1

            leechers = max(0, peers - seeders) if (peers >= 0 and seeders >= 0) else -1
            pub_ts = -1
            if pub_date_raw:
                try:
                    dt = email.utils.parsedate_to_datetime(pub_date_raw)
                    if dt.tzinfo is None:
                        dt = dt.replace(tzinfo=datetime.timezone.utc)
                    pub_ts = int(dt.timestamp())
                except Exception:
                    pub_ts = -1

            try:
                size_bytes = int(size_text)
            except ValueError:
                size_bytes = 0

            prettyPrinter({
                "link": link.replace("|", "%7C"),
                "name": title,
                "size": "{} B".format(size_bytes),
                "seeds": seeders,
                "leech": leechers,
                "engine_url": self.url.replace("|", "%7C"),
                "desc_link": comments.replace("|", "%7C"),
                "pub_date": pub_ts,
            })


if __name__ == "__main__":
    import sys
    q = urllib.parse.quote(" ".join(sys.argv[1:]) or "Dune")
    extto_torznab_proxy().search(q)
`;
}

module.exports = {
  renderQbittorrentPlugin
};
