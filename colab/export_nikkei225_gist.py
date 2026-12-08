"""
既存の Google Colab 日次集計ノートブック末尾に貼り付けて使う Gist 自動更新スニペット。
日経平均の日足OHLC DataFrame (columns: Date, Open, High, Low, Close) を
GitHub Gist (nikkei225.json) へ自動プッシュします。
"""
import datetime as dt
import json
import urllib.request


def push_nikkei225_to_gist(df, gist_id: str, github_token: str, filename: str = "nikkei225.json", days_limit: int = 500):
    """
    df: pandas.DataFrame with columns ['Date', 'Open', 'High', 'Low', 'Close'] (直近500営業日推奨)
    gist_id: 更新対象の既存Gist ID
    github_token: gist権限を持つ GitHub Personal Access Token
    """
    jst = dt.timezone(dt.timedelta(hours=9))
    bars = []
    for _, row in df.tail(days_limit).iterrows():
        bars.append({
            "date": str(row["Date"])[:10],
            "o": round(float(row["Open"]), 2),
            "h": round(float(row["High"]), 2),
            "l": round(float(row["Low"]), 2),
            "c": round(float(row["Close"]), 2),
        })

    payload_json = json.dumps({
        "symbol": "NI225",
        "updated_at": dt.datetime.now(tz=jst).strftime("%Y-%m-%d %H:%M JST"),
        "source": "Google Colab / J-Quants Pipeline",
        "data": bars,
    }, ensure_ascii=False, indent=2)

    body = json.dumps({
        "files": {filename: {"content": payload_json}}
    }).encode("utf-8")

    req = urllib.request.Request(
        f"https://api.github.com/gists/{gist_id}",
        data=body,
        method="PATCH",
        headers={
            "Authorization": f"Bearer {github_token}",
            "Accept": "application/vnd.github+json",
            "Content-Type": "application/json",
            "User-Agent": "nikkei225-smc-colab",
        },
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        res = json.loads(resp.read().decode("utf-8"))
        raw_url = res["files"][filename]["raw_url"]
        print(f"Updated Gist successfully! Raw URL: {raw_url}")
        return raw_url
