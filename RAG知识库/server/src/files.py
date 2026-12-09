"""删除文件 / 目录的小工具：Windows 上只读文件要先去掉只读属性才能删；删不掉的只记日志、不让整个操作失败。"""
import logging
import os
import shutil
import stat
from pathlib import Path

log = logging.getLogger(__name__)


def force_rmtree(path: Path) -> bool:
    """删除整个目录，返回是否删干净。"""
    if not path.exists():
        return True
    failed = []

    def onexc(func, p, exc):
        try:
            os.chmod(p, stat.S_IWRITE)
            func(p)
        except OSError:
            failed.append(p)

    shutil.rmtree(path, onexc=onexc)
    if failed or path.exists():
        log.warning("没能删干净 %s（%d 个文件可能正被占用）", path, len(failed))
        return False
    return True


def force_unlink(path: Path) -> bool:
    """删除一个文件（不存在也算成功），返回是否删掉。"""
    try:
        path.unlink(missing_ok=True)
        return True
    except PermissionError:
        try:
            os.chmod(path, stat.S_IWRITE)
            path.unlink(missing_ok=True)
            return True
        except OSError as e:
            log.warning("没能删除 %s：%s", path, e)
            return False
