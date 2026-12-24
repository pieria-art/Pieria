# TRMNL (e-ink) via the Alias plugin

Show your Pieria collection on a [TRMNL](https://usetrmnl.com/) e-ink display. TRMNL's built-in **Alias**
plugin downloads an image from a fixed URL on every refresh; Pieria's pull endpoint serves it already
cropped, dithered and sized to the device, so there is nothing to install on the TRMNL.

Each refresh advances to the next artwork in the collection you choose.

## Requirements

- A TRMNL account and device (OG or X).
- The TRMNL on the **same LAN** as your Pieria server, able to reach it over plain `http`.
- The server's **IP address** (see Troubleshooting for why not a `.local` name).

## Setup (admin card)

<!-- screenshot: admin card -->

1. Open **Settings → 📟 TRMNL** in the Pieria admin.
2. Pick your **Model**, **How it stands** (landscape or portrait), the **Collection** to show, and leave the **Display ID** as `trmnl` (or name it).
3. Check the **Server address**: it must be the server's IP (for example `http://192.168.1.50:8000`).
4. Copy the generated **Alias URL**. Use **Preview** to see what the device will get (each preview fetch
   advances that display's rotation).
5. In TRMNL, add the **Alias** plugin and paste the URL.
6. Set **Enable cache?** to **No**. With the cache on, TRMNL keeps showing the first image forever.
7. Add the plugin to your TRMNL playlist.

## Manual URLs

`GET {server}/display/{display_id}/current.png?device={preset}&playlist={collection}`

| Preset | Device | Size | Image | Byte cap |
|---|---|---|---|---|
| `trmnl-og` | TRMNL OG | 800x480 | 1-bit PNG | 90,000 |
| `trmnl-og-2bit` | TRMNL OG, firmware 1.6+ | 800x480 | 4 greys (2-bit PNG) | 90,000 |
| `trmnl-x` | TRMNL X | 1872x1404 | 16 greys (4-bit PNG) | 750,000 |

Example: `http://192.168.1.50:8000/display/trmnl/current.png?device=trmnl-og&playlist=Masterpieces`

**Standing it in portrait:** most portrait paintings lose a lot when cropped to a landscape screen. Turn the
TRMNL on its side and add `&rotate=270` (turned clockwise) or `&rotate=90` (turned counter-clockwise). The
picture is composed for the tall shape and sent sideways, so it is upright on the turned device. If it comes
out upside down, use the other value.

**Dark paintings:** on the OG presets, works that are dark overall are lifted so faces and detail survive with
only 2 or 4 shades. Lighter works keep their tones.

Explicit `w`, `h` or `palette` parameters override the preset's values. The response always carries a
`Content-Length` header, which TRMNL requires. Use `.png` with the presets. As `.bmp`, only `trmnl-og`
(1-bit) comes out as intended; the grey presets fall back to black and white.

## Troubleshooting

- **Blank or unchanged screen:** Alias's **Enable cache?** is not set to **No**; or the IP address is
  wrong; or the server isn't reachable from the TRMNL's Wi-Fi (different VLAN, guest network, firewall on
  the server's port).
- **`.local` or `localhost` in the URL:** TRMNL devices usually can't resolve mDNS names, and `localhost`
  is the TRMNL itself. Use the server's IP (router's device list, or `hostname -I` on the server). Give the
  server a fixed IP/DHCP reservation so the URL doesn't go stale.
- **Image too large:** handled automatically. If a picture would exceed the device's byte cap, Pieria
  re-compresses it, then falls back to fewer greys (16 → 4 → 2) until it fits.
- **Check the URL in a browser** (it should show a greyscale image); remember that each load advances the
  rotation.
