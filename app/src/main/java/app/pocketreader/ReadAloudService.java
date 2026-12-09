package app.pocketreader;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;

/**
 * Keeps reading aloud going when the app is in the background or the screen is off: a
 * foreground service with a notification showing the book, and Play / Pause / Stop buttons.
 * The voice itself is made and played by the page; the buttons are passed back to it.
 */
public class ReadAloudService extends Service {
    static final String ACTION_SHOW = "app.pocketreader.SHOW";
    static final String ACTION_TOGGLE = "app.pocketreader.TOGGLE";
    static final String ACTION_STOP = "app.pocketreader.STOP";
    private static final String CHANNEL = "read-aloud";
    private static final int ID = 7;

    /** Where the buttons go (the activity, which passes them to the page). */
    interface Listener {
        void onMediaButton(String action);
    }

    static volatile Listener listener;

    private PowerManager.WakeLock wake;

    /** The running service, if any (updates go straight to it: no new start from the background). */
    private static volatile ReadAloudService running;

    static void show(Context context, String title, String text, boolean playing) {
        ReadAloudService s = running;
        if (s != null) {
            s.update(title, text, playing);
            return;
        }
        Intent i = new Intent(context, ReadAloudService.class).setAction(ACTION_SHOW)
                .putExtra("title", title).putExtra("text", text).putExtra("playing", playing);
        if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(i);
        else context.startService(i);
    }

    static void hide(Context context) {
        context.stopService(new Intent(context, ReadAloudService.class));
    }

    @Override public IBinder onBind(Intent intent) {
        return null;
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? null : intent.getAction();
        if (ACTION_TOGGLE.equals(action) || ACTION_STOP.equals(action)) {
            Listener l = listener;
            if (l != null) l.onMediaButton(ACTION_TOGGLE.equals(action) ? "toggle" : "stop");
            if (ACTION_STOP.equals(action)) stopSelf();
            return START_NOT_STICKY;
        }
        String title = intent == null ? "" : intent.getStringExtra("title");
        String text = intent == null ? "" : intent.getStringExtra("text");
        boolean playing = intent != null && intent.getBooleanExtra("playing", false);
        Notification n = build(title, text, playing);
        if (Build.VERSION.SDK_INT >= 29) startForeground(ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
        else startForeground(ID, n);
        running = this;
        holdWake(playing);
        return START_NOT_STICKY;
    }

    private void update(String title, String text, boolean playing) {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        nm.notify(ID, build(title, text, playing));
        holdWake(playing);
    }

    private void holdWake(boolean playing) {
        if (wake == null) {
            PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
            wake = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "PocketReader:read-aloud");
            wake.setReferenceCounted(false);
        }
        // Generating speech needs the CPU even with the screen off; only while playing.
        if (playing) wake.acquire(6 * 60 * 60 * 1000L);
        else if (wake.isHeld()) wake.release();
    }

    @Override public void onDestroy() {
        if (running == this) running = null;
        if (wake != null && wake.isHeld()) wake.release();
        super.onDestroy();
    }

    private Notification build(String title, String text, boolean playing) {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel(CHANNEL) == null) {
            NotificationChannel ch = new NotificationChannel(CHANNEL, "Reading aloud", NotificationManager.IMPORTANCE_LOW);
            ch.setShowBadge(false);
            nm.createNotificationChannel(ch);
        }
        int imm = PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT;
        PendingIntent open = PendingIntent.getActivity(this, 0,
                new Intent(this, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), imm);
        PendingIntent toggle = PendingIntent.getService(this, 1,
                new Intent(this, ReadAloudService.class).setAction(ACTION_TOGGLE), imm);
        PendingIntent stop = PendingIntent.getService(this, 2,
                new Intent(this, ReadAloudService.class).setAction(ACTION_STOP), imm);
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, CHANNEL) : new Notification.Builder(this);
        b.setSmallIcon(R.drawable.ic_stat_read)
                .setContentTitle(title == null || title.isEmpty() ? "Pocket Reader" : title)
                .setContentText(text == null ? "" : text)
                .setContentIntent(open)
                .setOngoing(playing)
                .setShowWhen(false)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .addAction(new Notification.Action.Builder(android.graphics.drawable.Icon.createWithResource(this, R.drawable.ic_stat_read), playing ? "Pause" : "Play", toggle).build())
                .addAction(new Notification.Action.Builder(android.graphics.drawable.Icon.createWithResource(this, R.drawable.ic_stat_read), "Stop", stop).build())
                .setStyle(new Notification.MediaStyle().setShowActionsInCompactView(0, 1));
        return b.build();
    }
}
