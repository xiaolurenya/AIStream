# -*- coding: utf-8 -*-
"""金牌影视 (jiabaide.cn) —— TVBox 单文件源

由 OmniBox 脚本「金牌.js」(v1.1.5) 重构，接口规则与 [瑟]野果短剧.py 保持一致：
  * 移除 omnibox_sdk / spider_runner / crypto-js 依赖，改为 requests + hashlib + base.spider.Spider
  * 移除 OmniBox 的刮削元数据(processScraping/getScrapeMetadata)、弹幕(getDanmakuByFileName)、
    观看记录(addPlayHistory)，以及 OmniBox.request 的手工重定向（交给 requests.Session）
  * 保留：t/sign 签名、分类与筛选项、列表/搜索分页、详情分集、播放地址解析

接口签名（与原脚本一致）：
    qs   = 参数按 key 升序拼成 k=v&k=v（空值不参与）
    sign = SHA1( MD5( qs + "&key=" + APP_KEY + "&t=" + 毫秒时间戳 ) )
    请求头带上 t 与 sign

站点: https://www.jiabaide.cn
"""
import hashlib
import json
import re
import threading
import time

import requests

try:
    from base.spider import Spider as BaseSpider
except Exception:
    class BaseSpider:
        pass


_DEFAULT_HOST = "https://www.jiabaide.cn"
_APP_KEY = "cb808529bae6b6be45ecfab29a4889bc"
_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36"

# (接口字段, TVBox filter key, 显示名)
_CLASS_NAMES = (
    ("typeList", "type", "类型"),
    ("plotList", "class", "剧情"),
    ("districtList", "area", "地区"),
    ("languageList", "lang", "语言"),
    ("yearList", "year", "年份"),
    ("serialList", "by", "排序"),
)
# 排序项接口不返回，按原脚本内置
_SORT_VALUES = (
    ("最近更新", "1"),
    ("添加时间", "2"),
    ("人气高低", "3"),
    ("评分高低", "4"),
)

_TAG_PATTERN = re.compile(r"<[^>]*>")


class Spider(BaseSpider):
    def __init__(self):
        self.host = _DEFAULT_HOST
        self.name = "金牌影视"
        self.headers = {
            "User-Agent": _UA,
            "Referer": self.host + "/",
        }
        self.session = requests.Session()
        self.session.headers.update(self.headers)
        self.classes = []
        self._filters = {}
        self._filters_at = 0.0
        self._lock = threading.Lock()

    def init(self, extend=""):
        if extend:
            try:
                cfg = json.loads(extend)
                self.host = (cfg.get("site") or cfg.get("url") or self.host).rstrip("/")
                self.headers["Referer"] = self.host + "/"
                self.session.headers.update(self.headers)
            except Exception:
                None

    def getName(self):
        return self.name

    # ------------------------------------------------------------------ 首页
    def homeContent(self, filter):
        classes, filters = self._build_filters()
        data = self._api("/api/mw-movie/anonymous/home/hotSearch") or {}
        items = [self._vod(v) for v in (data.get("data") or []) if isinstance(v, dict)]
        return {"class": classes, "filters": filters, "list": items, "parse": 0, "jx": 0}

    # ------------------------------------------------------------------ 分类
    def categoryContent(self, tid, pg, filter, extend):
        pg = self._int(pg, 1)
        tid = self._text(tid) or "1"
        ext = self._extend(extend)
        params = {
            "area": self._text(ext.get("area")),
            "lang": self._text(ext.get("lang")),
            "pageNum": str(pg),
            "pageSize": "30",
            "sort": self._text(ext.get("by")) or "1",
            "sortBy": "1",
            "type": self._text(ext.get("type")),
            "type1": tid,
            "v_class": self._text(ext.get("class")),
            "year": self._text(ext.get("year")),
        }
        data = (self._api("/api/mw-movie/anonymous/video/list", params) or {}).get("data") or {}
        items = [self._vod(v) for v in (data.get("list") or []) if isinstance(v, dict)]
        return {
            "page": pg,
            "pagecount": self._int(data.get("totalPage"), 0) or pg,
            "limit": self._int(data.get("pageSize"), 30) or 30,
            "total": self._int(data.get("totalCount"), 0) or len(items),
            "list": items,
            "parse": 0,
            "jx": 0,
        }

    # ------------------------------------------------------------------ 详情
    def detailContent(self, ids):
        vid = self._vid(ids[0] if ids else "")
        if not vid:
            return {"list": []}
        data = (self._api("/api/mw-movie/anonymous/video/detail", {"id": vid}) or {}).get("data") or {}
        if not data:
            return {"list": []}

        eps = [e for e in (data.get("episodeList") or []) if isinstance(e, dict) and self._text(e.get("nid"))]
        single = len(eps) == 1
        play = []
        for i, e in enumerate(eps):
            seq = self._int(e.get("sort"), 0) or (i + 1)
            label = "正片" if single else "第%d集" % seq
            play.append("%s$%s|%s" % (label, vid, self._text(e.get("nid"))))

        year = self._text(data.get("vodYear")) or self._text(data.get("vodPubdate"))[:4]
        vod = {
            "vod_id": vid,
            "vod_name": self._text(data.get("vodName")) or vid,
            "vod_pic": self._text(data.get("vodPic")),
            "type_name": self._text(data.get("vodClass")),
            "vod_year": year,
            "vod_area": self._text(data.get("vodArea")),
            "vod_lang": self._text(data.get("vodLang")),
            "vod_remarks": self._text(data.get("vodRemarks")),
            "vod_actor": self._text(data.get("vodActor")),
            "vod_director": self._text(data.get("vodDirector")),
            "vod_content": self._clean(data.get("vodContent")),
            "vod_play_from": self.name,
            "vod_play_url": "#".join(play),
        }
        return {"list": [vod], "parse": 0, "jx": 0}

    # ------------------------------------------------------------------ 搜索
    def searchContent(self, key, quick, pg="1"):
        pg = self._int(pg, 1)
        keyword = self._text(key)
        if not keyword:
            return {"page": pg, "pagecount": 0, "limit": 30, "total": 0, "list": [], "parse": 0, "jx": 0}
        params = {"keyword": keyword, "pageNum": str(pg), "pageSize": "30"}
        data = (self._api("/api/mw-movie/anonymous/video/searchByWordPageable", params) or {}).get("data") or {}
        items = [self._vod(v) for v in (data.get("list") or []) if isinstance(v, dict)]
        return {
            "page": pg,
            "pagecount": self._int(data.get("totalPage"), 0) or pg,
            "limit": self._int(data.get("pageSize"), 30) or 30,
            "total": self._int(data.get("totalCount"), 0) or len(items),
            "list": items,
            "parse": 0,
            "jx": 0,
        }

    # ------------------------------------------------------------------ 播放
    def playerContent(self, flag, id, vipFlags):
        vid, nid = self._split(id)
        header = {
            "User-Agent": self.headers["User-Agent"],
            "Referer": self.host + "/",
            "Origin": self.host,
        }
        if not vid or not nid:
            return {"parse": 1, "playUrl": "", "url": "", "jx": 0, "header": header}
        params = {"clientType": "3", "id": vid, "nid": nid}
        data = (self._api("/api/mw-movie/anonymous/v2/video/episode/url", params) or {}).get("data") or {}
        urls = [x for x in (data.get("list") or []) if isinstance(x, dict) and self._text(x.get("url"))]
        # 多清晰度时取最高一档
        urls.sort(key=lambda x: -self._int(x.get("resolution"), 0))
        url = self._text(urls[0].get("url")) if urls else ""
        return {"parse": 0 if url else 1, "playUrl": "", "url": url, "jx": 0, "header": header}

    # ------------------------------------------------------------------ 接口
    def _api(self, path, params=None):
        clean = {}
        for k, v in (params or {}).items():
            v = self._text(v)
            if v:
                clean[k] = v
        qs = "&".join("%s=%s" % (k, clean[k]) for k in sorted(clean))
        t = str(int(time.time() * 1000))
        raw = (qs + "&" if qs else "") + "key=%s&t=%s" % (_APP_KEY, t)
        sign = hashlib.sha1(hashlib.md5(raw.encode("utf-8")).hexdigest().encode("utf-8")).hexdigest()
        url = self.host + path + (("?" + qs) if qs else "")
        headers = {
            "User-Agent": self.headers["User-Agent"],
            "Referer": self.host + "/",
            "t": t,
            "sign": sign,
        }
        for _ in range(2):
            try:
                r = self.session.get(url, headers=headers, timeout=20, verify=False)
                if r.status_code != 200:
                    time.sleep(0.3)
                    continue
                data = r.json()
                if not isinstance(data, dict):
                    time.sleep(0.3)
                    continue
                code = data.get("code")
                if code not in (None, 0, "0", 200, "200"):
                    return None
                return data
            except Exception:
                time.sleep(0.3)
        return None

    # ------------------------------------------------------------------ 分类与筛选
    def _build_filters(self):
        with self._lock:
            if self.classes and self._filters and time.time() - self._filters_at < 1800:
                return self.classes, self._filters

        classes = []
        type_data = self._api("/api/mw-movie/anonymous/get/filer/type") or {}
        for item in type_data.get("data") or []:
            if not isinstance(item, dict):
                continue
            tid = self._text(item.get("typeId"))
            name = self._text(item.get("typeName"))
            if tid and name:
                classes.append({"type_id": tid, "type_name": name})

        fdata = (self._api("/api/mw-movie/anonymous/v1/get/filer/list") or {}).get("data") or {}
        filters = {}
        for c in classes:
            tid = c["type_id"]
            groups = []
            for raw_key, key, name in _CLASS_NAMES:
                values = [{"n": "全部", "v": ""}]
                if raw_key == "serialList":
                    values += [{"n": n, "v": v} for n, v in _SORT_VALUES]
                else:
                    for it in ((fdata.get(tid) or {}).get(raw_key) or []):
                        if not isinstance(it, dict):
                            continue
                        label = self._text(it.get("itemText"))
                        if not label:
                            continue
                        # typeList 传 itemValue（数字 id），其余筛选项传 itemText
                        val = self._text(it.get("itemValue")) if raw_key == "typeList" else label
                        values.append({"n": label, "v": val})
                if len(values) > 1:
                    groups.append({"key": key, "name": name, "value": values})
            if groups:
                filters[tid] = groups

        with self._lock:
            if classes:
                self.classes = classes
                self._filters = filters
                self._filters_at = time.time()
        return self.classes, self._filters

    # ------------------------------------------------------------------ 工具
    def _vod(self, v):
        remarks = "_".join([x for x in (self._text(v.get("vodRemarks")), self._text(v.get("vodDoubanScore"))) if x])
        year = self._text(v.get("vodPubdate"))[:4]
        return {
            "vod_id": self._text(v.get("vodId")),
            "vod_name": self._text(v.get("vodName")),
            "vod_pic": self._text(v.get("vodPic")),
            "vod_remarks": remarks,
            "vod_year": year,
        }

    def _extend(self, extend):
        if isinstance(extend, dict):
            return extend
        if isinstance(extend, str) and extend.strip():
            try:
                cfg = json.loads(extend)
                if isinstance(cfg, dict):
                    return cfg
            except Exception:
                return {}
        return {}

    def _vid(self, x):
        s = self._text(x)
        if "|" in s:
            s = s.split("|", 1)[0]
        return s

    def _split(self, x):
        p = self._text(x).split("|", 1)
        return p[0], (p[1] if len(p) > 1 else "")

    def _clean(self, s):
        return re.sub(r"\s+", " ", _TAG_PATTERN.sub(" ", self._text(s))).strip()

    def _text(self, v):
        return str("" if v is None else v).strip()

    def _int(self, x, d=0):
        try:
            return int(str(x).strip())
        except Exception:
            return d
