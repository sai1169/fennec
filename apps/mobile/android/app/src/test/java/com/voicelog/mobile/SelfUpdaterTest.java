package com.voicelog.mobile;

import static org.junit.Assert.assertEquals;

import java.io.File;
import java.nio.file.Files;
import org.junit.Test;

public class SelfUpdaterTest {
    @Test
    public void unpacksTheAppFromItsZip() throws Exception {
        File zip = File.createTempFile("fennec", ".zip");
        File apk = new File(zip.getPath() + ".apk");
        try (java.util.zip.ZipOutputStream out = new java.util.zip.ZipOutputStream(Files.newOutputStream(zip.toPath()))) {
            out.putNextEntry(new java.util.zip.ZipEntry("app-debug.apk"));
            out.write("the app".getBytes("UTF-8"));
        }
        SelfUpdater.unpackApk(zip, apk);
        assertEquals("the app", new String(Files.readAllBytes(apk.toPath()), "UTF-8"));
        assertEquals(true, zip.delete() && apk.delete());
    }

    @Test
    public void checksDownloadsAgainstTheirFingerprint() throws Exception {
        File f = File.createTempFile("fennec", ".bin");
        Files.write(f.toPath(), "abc".getBytes("UTF-8"));
        assertEquals("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", SelfUpdater.sha256(f));
        assertEquals(true, f.delete());
    }
}
