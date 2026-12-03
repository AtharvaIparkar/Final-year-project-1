FROM python:3.12-slim

WORKDIR /app

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

RUN apt-get update && apt-get install -y --no-install-recommends \
    tesseract-ocr \
    tesseract-ocr-eng \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN --mount=type=bind,from=wheelhouse,target=/tmp/wheelhouse \
    pip install --no-index --find-links=/tmp/wheelhouse --no-cache-dir -r requirements.txt

COPY app ./app

RUN addgroup --system appgroup && adduser --system --ingroup appgroup --no-create-home appuser
USER appuser

EXPOSE 8000

CMD ["uvicorn", "app.main:create_app", "--factory", "--host", "0.0.0.0", "--port", "8000"]
