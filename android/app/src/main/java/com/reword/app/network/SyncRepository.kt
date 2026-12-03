package com.reword.app.network

import com.google.gson.Gson
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.reword.app.crypto.CryptoEngine
import com.reword.app.crypto.SecureStorage
import com.reword.app.model.SyncPayload
import com.reword.app.model.Vault
import com.reword.app.model.VaultResponse
import com.reword.app.service.CredentialSaver
import com.reword.app.service.VaultMerger
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.util.concurrent.TimeUnit

/**
 * Repository for synchronizing encrypted vaults with the Cloudflare Worker.
 */
class SyncRepository(private val storage: SecureStorage) {

    private val client = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
        .build()

    private val gson = Gson()
    private val jsonMediaType = "application/json; charset=utf-8".toMediaType()

    /**
     * Sanitizes worker URL exactly as core.js:cleanWorkerUrl does.
     */
    fun cleanWorkerUrl(rawUrl: String): String {
        var u = rawUrl.trim()
        u = u.replace(Regex("['\"`‘’“”′‘]+"), "")
        u = u.replace(Regex("/+$"), "").replace(Regex("/vault$"), "")
        u = u.trim().replace(Regex("^/+"), "")
        if (u.isNotEmpty() && !u.startsWith("http://", ignoreCase = true) && !u.startsWith("https://", ignoreCase = true)) {
            u = "https://$u"
        }
        return u
    }

    /**
     * Pulls the encrypted vault from Cloudflare Worker.
     */
    suspend fun pullVault(syncId: String, rawWorkerUrl: String): Result<VaultResponse> = withContext(Dispatchers.IO) {
        try {
            val workerUrl = cleanWorkerUrl(rawWorkerUrl)
            val hashId = CryptoEngine.hashId(syncId)
            val targetUrl = "$workerUrl/vault?id=$hashId"

            val request = Request.Builder()
                .url(targetUrl)
                .get()
                .build()

            client.newCall(request).execute().use { response ->
                if (response.code == 404) return@withContext Result.success(VaultResponse()) // nothing stored yet
                if (!response.isSuccessful) {
                    val body = response.body?.string().orEmpty()
                    return@withContext Result.failure(Exception("HTTP ${response.code}: $body"))
                }
                val body = response.body?.string() ?: return@withContext Result.failure(Exception("Empty body"))
                val vaultResp = gson.fromJson(body, VaultResponse::class.java)
                Result.success(vaultResp)
            }
        } catch (e: Exception) {
            Result.failure(e)
        }
    }

    /**
     * Pushes the encrypted vault blob to Cloudflare Worker. false = the server has a newer vault (409).
     */
    suspend fun pushVault(
        syncId: String,
        rawWorkerUrl: String,
        encryptedBlob: String,
        timestamp: Long
    ): Result<Boolean> = withContext(Dispatchers.IO) {
        try {
            val workerUrl = cleanWorkerUrl(rawWorkerUrl)
            val hashId = CryptoEngine.hashId(syncId)
            val targetUrl = "$workerUrl/vault"

            val payload = SyncPayload(id = hashId, data = encryptedBlob, ts = timestamp)
            val jsonBody = gson.toJson(payload).toRequestBody(jsonMediaType)

            val request = Request.Builder()
                .url(targetUrl)
                .post(jsonBody)
                .build()

            client.newCall(request).execute().use { response ->
                if (response.isSuccessful || response.code == 409) {
                    Result.success(response.isSuccessful)
                } else {
                    val err = response.body?.string().orEmpty()
                    Result.failure(Exception("HTTP ${response.code}: $err"))
                }
            }
        } catch (e: Exception) {
            Result.failure(e)
        }
    }

    private data class Merged(val vault: Vault, val blob: String, val ts: Long, val upload: Boolean)

    /**
     * Merges the cloud vault with the local one, stores the result and uploads it when the cloud lacks something.
     * @param openSession false for background syncs, which must not reopen a vault the user has locked.
     * @param replaceLocal the user connected to a different Sync ID, so the old local vault must not be mixed in.
     */
    suspend fun sync(password: String, openSession: Boolean = true, replaceLocal: Boolean = false): Result<Vault> =
        withContext(Dispatchers.Default) {
            val syncId = storage.syncId ?: return@withContext Result.failure(Exception("Sync ID not set"))
            val workerUrl = storage.workerUrl ?: return@withContext Result.failure(Exception("Worker URL not set"))
            var vault: Vault? = null
            for (attempt in 1..3) {
                val remote = pullVault(syncId, workerUrl).getOrElse { return@withContext Result.failure(it) }
                val merged = try {
                    CredentialSaver.locked { mergeRemote(remote, password, openSession, replaceLocal && attempt == 1) }
                } catch (e: kotlinx.coroutines.CancellationException) { throw e }
                catch (e: NoSuchElementException) {
                    return@withContext Result.failure(Exception("لم يتم العثور على خزنة بهذا الـ Sync ID"))
                } catch (_: Exception) {
                    // Also covers a master password changed on another device: that vault is never overwritten.
                    return@withContext Result.failure(Exception("فشل فك تشفير الخزينة. تأكد من كلمة المرور الرئيسية."))
                }
                vault = merged.vault
                // On conflict merge again; any other push failure keeps the local vault for the next sync.
                if (!merged.upload || pushVault(syncId, workerUrl, merged.blob, merged.ts).getOrNull() != false) break
            }
            Result.success(vault!!)
        }

    private fun mergeRemote(remote: VaultResponse, password: String, openSession: Boolean, replaceLocal: Boolean): Merged {
        fun open(blob: String): JsonObject = JsonParser.parseString(CryptoEngine.decrypt(blob, password)).asJsonObject
        val localBlob = storage.vaultBlob.takeUnless { replaceLocal }
        val theirs = remote.data.takeIf { it.isNotEmpty() }?.let { open(it) }
        val ours = localBlob?.let {
            // An unreadable local copy is only replaced by a cloud vault that opens with this password.
            try { open(it) } catch (e: Exception) { if (theirs == null) throw e else null }
        }
        val root = when {
            ours == null -> theirs ?: throw NoSuchElementException()
            theirs == null -> ours
            else -> VaultMerger.merge(ours, theirs.deepCopy(), remote.ts > storage.vaultTs)
        }
        val upload = root != theirs
        val blob = if (upload) CryptoEngine.encrypt(root.toString(), password) else remote.data
        // Must exceed the server timestamp even when another device's clock is ahead.
        val ts = if (upload) maxOf(System.currentTimeMillis(), remote.ts + 1) else remote.ts
        check(storage.saveVault(blob, ts)) { "Encrypted vault save failed" }
        val vault = gson.fromJson(root, Vault::class.java)
        if (openSession || SecureStorage.activeMasterPassword == password) SecureStorage.setSession(vault, password)
        return Merged(vault, blob, ts, upload)
    }
}
