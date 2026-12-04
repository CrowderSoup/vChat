from django.urls import path

from . import views

urlpatterns = [
    path("api/blobs", views.create, name="blob-create"),
    path("api/blobs/<uuid:blob_id>", views.get, name="blob-get"),
]
