"""Build the Mayoi plugin folder and a reproducible ZIP archive."""

import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


def build():
    root = Path(__file__).resolve().parents[1]
    manifest = json.loads((root / "plugin.json").read_text(encoding="utf-8"))
    name = manifest["name"]
    output = root / "dist"
    plugin = output / name
    html_path = manifest["contributes"]["webviews"][0]["path"]
    panel = (root / "assets" / "panel-template.html").read_text(encoding="utf-8")
    for label, path, start, end in (
        ('<link rel="stylesheet" href="assets/panel.css">', "assets/panel.css", "<style>", "</style>"),
        ('<script defer src="assets/panel.js"></script>', "assets/panel.js", "<script defer>", "</script>"),
    ):
        if panel.count(label) != 1:
            raise ValueError(f"Expected one reference to {path} in {html_path}")
        asset = (root / path).read_text(encoding="utf-8")
        if end in asset.lower():
            raise ValueError(f"{path} contains an HTML closing tag")
        panel = panel.replace(label, start + "\n" + asset + "\n" + end)
    # Inline scripts ignore defer. Execute the panel after its markup is parsed.
    closing = "</body>"
    start = panel.index("<script defer>")
    end = panel.index("</script>", start) + len("</script>")
    script = panel[start:end].replace("<script defer>", "<script>", 1)
    panel = (panel[:start] + panel[end:]).replace(closing, script + "\n" + closing, 1)

    paths = ["plugin.json", manifest["main"], *sorted(path.relative_to(root).as_posix()
             for path in (root / "src").glob("*.mjs"))]
    files = {path: (root / path).read_bytes() for path in paths}
    files[html_path] = panel.encode("utf-8")
    if any(len(data) > 1024 * 1024 for data in files.values()):
        raise ValueError("A bundled file exceeds Mayoi's 1 MiB limit")

    for path, data in files.items():
        destination = plugin / path
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(data)

    archive = output / f"{name}-{manifest['version']}.zip"
    with ZipFile(archive, "w", compression=ZIP_DEFLATED) as bundle:
        for path, data in sorted(files.items()):
            info = ZipInfo(f"{name}/{path}")
            info.compress_type = ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            bundle.writestr(info, data)
    with ZipFile(archive) as bundle:
        if bundle.testzip() is not None:
            raise ValueError("The packaged ZIP did not pass verification")
    print(archive)


if __name__ == "__main__":
    build()
