package com.reword.app.service

import com.google.gson.JsonArray
import com.google.gson.JsonObject

/** Same rules as mergeVaults in core.js and extension/crypto.js. */
internal object VaultMerger {
    /**
     * Merges [remote] into [local] in place. Accounts are only removed by an explicit entry in "deleted"
     * ("siteId" or "siteId/accountId" -> time), never because another copy lacks them.
     */
    fun merge(local: JsonObject, remote: JsonObject, preferRemote: Boolean): JsonObject {
        val deleted = JsonObject()
        for (source in listOf(remote, local)) source.obj("deleted")?.entrySet()?.forEach { (key, ts) ->
            deleted.addProperty(key, maxOf(ts.asLong, deleted.long(key)))
        }
        val sites = local.array("sites")
        for (theirs in remote.array("sites").map { it.asJsonObject }) {
            val ours = sites.map { it.asJsonObject }.firstOrNull { it.id() == theirs.id() }
            if (ours == null) { sites.add(theirs); continue }
            val accounts = ours.array("accounts")
            for (account in theirs.array("accounts").map { it.asJsonObject }) {
                val mine = accounts.map { it.asJsonObject }.firstOrNull { it.id() == account.id() }
                if (mine == null) accounts.add(account)
                else if (modified(account) > modified(mine) || (preferRemote && modified(account) == modified(mine))) {
                    account.entrySet().forEach { (key, value) -> mine.add(key, value) }
                }
            }
            if (preferRemote) theirs.entrySet().forEach { (key, value) -> if (key != "accounts") ours.add(key, value) }
        }
        if (deleted.size() > 0) {
            local.add("deleted", deleted)
            val kept = JsonArray()
            for (site in sites.map { it.asJsonObject }) {
                val accounts = JsonArray()
                site.array("accounts").map { it.asJsonObject }.filter {
                    val ts = maxOf(deleted.long(site.id()), deleted.long("${site.id()}/${it.id()}"))
                    ts == 0L || modified(it) > ts
                }.forEach { accounts.add(it) }
                site.add("accounts", accounts)
                if (deleted.long(site.id()) == 0L || accounts.size() > 0) kept.add(site)
            }
            local.add("sites", kept)
        }
        return local
    }

    fun markDeleted(root: JsonObject, key: String) {
        val deleted = root.obj("deleted") ?: JsonObject().also { root.add("deleted", it) }
        deleted.addProperty(key, System.currentTimeMillis())
    }

    private fun JsonObject.obj(key: String) = get(key)?.takeIf { it.isJsonObject }?.asJsonObject
    private fun JsonObject.array(key: String) =
        get(key)?.takeIf { it.isJsonArray }?.asJsonArray ?: JsonArray().also { add(key, it) }
    private fun JsonObject.long(key: String) = get(key)?.takeIf { it.isJsonPrimitive }?.asLong ?: 0L
    private fun JsonObject.id() = get("id")?.takeIf { it.isJsonPrimitive }?.asString.orEmpty()
    private fun modified(a: JsonObject) = a.long("lastModified").takeIf { it != 0L } ?: a.long("updated")
}
