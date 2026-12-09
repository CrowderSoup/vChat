# Nothing calls this plugin over JNI by name; ML Kit ships its own rules.

# ML Kit pulls in WorkManager, which opens its Room database by reflection
# (Room looks up the generated WorkDatabase_Impl by name). R8 stripped or
# renamed it, so v0.1.114 crashed at launch ("Failed to create an instance
# of androidx.work.impl.WorkDatabase"). Keep every Room database and its
# generated implementation, and WorkManager's workers.
-keep class * extends androidx.room.RoomDatabase { <init>(); }
-keep class **_Impl { <init>(); }
-keep class androidx.work.impl.** { *; }
-keep class * extends androidx.work.ListenableWorker { <init>(...); }
-keep class * extends androidx.work.InputMerger { <init>(); }
