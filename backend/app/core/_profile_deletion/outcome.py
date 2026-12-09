from __future__ import annotations

from app.storage.profile_barrier import digest


TIMING_KEYS = ("preview_ms", "freeze_ms", "item_ms", "commit_rebuild_ms")

def empty_timings():
    return dict.fromkeys(TIMING_KEYS)


CONFIRM_SUFFIX = "删除档案"


def digest_matches(envelope, recorded):
    """同时接受归一摘要与旧版完整摘要：已签发的记录与预览不能被升级作废。"""
    return recorded in {digest(envelope), deletion_digest(envelope)}


def deletion_digest(envelope):
    """删除范围摘要：共享派生摘要本就会按剩余对象重建，其当前哈希不参与冻结。

    与存储侧 freeze 的豁免保持一致；否则一次合法的后台摘要重写就会让
    预览到确认之间的范围摘要失效，表现为"内容已变化"而待删对象一个未动。
    """
    items = [({**item, "expected_digest": None} if item.get("disposition") == "rebuild" else item)
             for item in envelope.get("items", [])]
    return digest({**envelope, "items": items})


class ProfileDeleteOutcome:
    HTTP_STATUS = {"deleted": 200, "idempotent_replay": 200, "preview": 200, "status": 200,
                   "accepted": 202, "released": 200, "validation_failed": 422, "state_conflict": 409, "deleting": 409,
                   "not_found": 404, "forbidden": 403, "persistence_failed": 503}

    def __init__(self, result, body):
        self.result, self.body = result, body
        self.body.setdefault("timings_ms", empty_timings())

    def to_response(self):
        return self.HTTP_STATUS[self.result], {**self.body, "result": self.result}


def failure(code):
    result = "persistence_failed"
    if code in {"workflow_busy", "deleting", "profile_deleted", "version_conflict", "inventory_changed", "preview_expired", "command_conflict", "recovery_verification_required", "progress_recorded"}:
        result = "state_conflict"
    elif code == "validation_failed":
        result = "validation_failed"
    elif code == "scope_not_found":
        result = "not_found"
    elif code == "forbidden":
        result = "forbidden"
    if code == 'storage_directory_delete_unsupported':
        message = "当前存储版本不支持合同要求的安全空目录删除，尚未受理删除"
    elif code == 'forbidden':
        message = "当前会话没有删除权限，请重新建立会话后重试"
    elif code == 'command_conflict':
        message = "删除命令与原持久记录不一致，未执行任何操作"
    elif code == 'progress_recorded':
        message = "该删除命令已有删除进度，只能继续完成，不能放弃"
    elif code == 'preview_expired':
        message = "影响预览已过期（此前可能等待较久），未执行任何删除；请重新核验预览后再确认"
    elif code == 'inventory_changed':
        message = "档案内容在预览后发生变化，未执行任何删除；请重新核验预览"
    elif code == 'workflow_busy':
        message = "当前有分析或写入正在进行，删除了等待超时且未执行；请稍后重新核验"
    elif code == 'deleting':
        message = "该档案另有一条删除命令正在处理，未执行本次删除"
    elif code == 'recovery_verification_required':
        message = "删除原命令的持久记录不可核验，未执行任何操作"
    else:
        message = "删除未完成，请保留原命令并核验后续办"
    return ProfileDeleteOutcome(result, {"error": {"code": code}, "message": message})
