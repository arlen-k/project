"""知识库管理：一个知识库 = 一个 Chroma 集合 + 一个原文件目录 + 一份关键词索引 + data 库里的一行（名称、说明）。

默认知识库 id 为 default，沿用原来的集合 knowledge 和 docs/ 目录，老数据不用迁移。
其他知识库的 id 是 8 位随机字符（只含小写字母和数字，可以安全地拼进集合名和目录名）。
"""
import os
import re
from uuid import uuid4

import config
import retrieval
import service_db as db
import store
from files import force_rmtree

_ID = re.compile(r"^[a-z0-9]{1,32}$")


class NotFound(KeyError):
    pass


class InUse(ValueError):
    pass


def require(kb_id: str) -> dict:
    """知识库存在就返回它，否则抛 NotFound（API 转成 404）。"""
    info = db.get_kb(kb_id) if _ID.match(kb_id or "") and not store.is_dropped(kb_id) else None
    if info is None:
        raise NotFound(kb_id)
    return info


def list_all() -> list[dict]:
    """全部知识库，带切片数（不加载向量模型）。"""
    return [k | {"chunks": store.count(k["id"])} for k in db.list_kbs()]


def create(name: str, description: str = "") -> dict:
    kb_id = db.new_id()
    info = db.add_kb(kb_id, name, description)
    config.kb_docs_dir(kb_id).mkdir(parents=True, exist_ok=True)
    return info | {"chunks": 0}


def update(kb_id: str, name: str | None = None, description: str | None = None) -> dict:
    require(kb_id)
    return db.update_kb(kb_id, name, description) | {"chunks": store.count(kb_id)}


def delete(kb_id: str) -> None:
    """删除知识库：向量、原文件、关键词索引、名称。

    默认知识库不能删；有客服正在用它回答时不能删；里面有文件正被其他程序打开时不能删（都抛 InUse，API 返回 409），
    这几种情况下什么都不改。设置里指着它、但没开"用知识库回答"的客服，改回默认知识库。
    """
    require(kb_id)
    if kb_id == config.DEFAULT_KB:
        raise InUse("默认知识库不能删除")
    users = db.bots_using_kb(kb_id)
    if users:
        raise InUse(f"客服“{'、'.join(b['name'] for b in users)}”正在用这个知识库，请先在客服设置里换成别的知识库")

    # 先把原文件目录整个挪走：里面有文件被 Office 等占用时这里就失败，此时向量还没动
    folder = config.kb_docs_dir(kb_id)
    trash = config.UPLOAD_TMP / f"deleted-kb-{kb_id}-{uuid4().hex[:8]}"
    if folder.exists():
        trash.parent.mkdir(parents=True, exist_ok=True)
        try:
            os.replace(folder, trash)
        except PermissionError:
            raise InUse("知识库里有文件正被其他程序打开（比如 Word / Excel / WPS），请关闭后再删除") from None
    try:
        store.drop_store(kb_id)
    except BaseException:
        if trash.exists():
            os.replace(trash, folder)
        raise
    retrieval.invalidate(kb_id)
    db.remove_kb(kb_id)
    db.reset_kb_setting(kb_id)
    force_rmtree(trash)  # 只读文件也删；实在删不掉的只记日志（已经不属于任何知识库）
