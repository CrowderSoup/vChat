import pytest


@pytest.fixture
def aaron(db, django_user_model):
    return django_user_model.objects.create_user("aaron", first_name="Aaron", password="x")


@pytest.fixture
def signed_in(client, aaron):
    client.force_login(aaron)
    return client
