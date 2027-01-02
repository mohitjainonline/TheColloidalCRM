package com.thecolloidal.oneteam;

import android.content.Context;
import androidx.annotation.NonNull;
import androidx.work.Constraints;
import androidx.work.ExistingPeriodicWorkPolicy;
import androidx.work.ExistingWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.PeriodicWorkRequest;
import androidx.work.WorkManager;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import java.util.concurrent.TimeUnit;

/** WorkManager job: one sync round. Periodic (~15 min, Android's minimum) and once shortly after each call. */
public class SyncWorker extends Worker {
    private static final String PERIODIC = "one-team-sync";
    private static final String AFTER_CALL = "one-team-after-call";

    public SyncWorker(@NonNull Context c, @NonNull WorkerParameters p) { super(c, p); }

    @NonNull @Override public Result doWork() {
        SyncEngine.run(getApplicationContext());
        return Result.success();
    }

    private static Constraints online() { return new Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build(); }

    /** On when this phone may sync (configured + call log allowed), off otherwise. */
    static void schedule(Context c, boolean on) {
        WorkManager wm = WorkManager.getInstance(c);
        if (!on || !BuildConfig.CALL_TRACKING) { wm.cancelUniqueWork(PERIODIC); return; }
        wm.enqueueUniquePeriodicWork(PERIODIC, ExistingPeriodicWorkPolicy.KEEP,
            new PeriodicWorkRequest.Builder(SyncWorker.class, 15, TimeUnit.MINUTES).setConstraints(online()).build());
    }

    /** A call just ended: sync in ~20 s (the recorder finishes writing the file first). */
    static void afterCall(Context c) {
        if (!BuildConfig.CALL_TRACKING) return;
        WorkManager.getInstance(c).enqueueUniqueWork(AFTER_CALL, ExistingWorkPolicy.REPLACE,
            new OneTimeWorkRequest.Builder(SyncWorker.class).setInitialDelay(20, TimeUnit.SECONDS).setConstraints(online()).build());
    }
}
