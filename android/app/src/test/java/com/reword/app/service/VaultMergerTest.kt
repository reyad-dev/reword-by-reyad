package com.reword.app.service

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import org.junit.Assert.assertEquals
import org.junit.Test

class VaultMergerTest {
    private fun vault(accounts: String, extra: String = ""): JsonObject =
        JsonParser.parseString("""{"sites":[{"id":"s","accounts":[$accounts]}]$extra}""").asJsonObject

    private fun JsonObject.passwords() = getAsJsonArray("sites").flatMap { it.asJsonObject.getAsJsonArray("accounts") }
        .map { it.asJsonObject.get("pass").asString }

    private val a = """{"id":"a","pass":"a1","lastModified":10}"""
    private val b = """{"id":"b","pass":"b1","lastModified":20}"""

    @Test fun staleRemoteNeverRemovesSavedPassword() {
        assertEquals(listOf("a1", "b1"), VaultMerger.merge(vault("$a,$b"), vault(a), true).passwords())
        assertEquals(listOf("a1", "b1"), VaultMerger.merge(vault(a), vault("$a,$b"), false).passwords())
    }

    @Test fun newestPasswordWinsRegardlessOfVaultTimestamp() {
        val newer = """{"id":"a","pass":"a2","lastModified":30}"""
        assertEquals(listOf("a2"), VaultMerger.merge(vault(newer), vault(a), true).passwords())
        assertEquals(listOf("a2"), VaultMerger.merge(vault(a), vault(newer), false).passwords())
    }

    @Test fun deletionReachesOtherDevices() {
        val root = vault("$a,$b")
        CredentialSaver.removeAccount(root, "s", "a")
        assertEquals(listOf("b1"), VaultMerger.merge(vault("$a,$b"), root, true).passwords())
        assertEquals(0, VaultMerger.merge(vault(a), vault("", ""","deleted":{"s":15}"""), true).getAsJsonArray("sites").size())
    }
}
