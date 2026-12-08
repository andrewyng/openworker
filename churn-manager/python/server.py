"""
이탈 예측 FastAPI 서버
Electron Main Process에서 자식 프로세스로 실행됨
"""

import sys
import os
import argparse
import numpy as np
import joblib
from fastapi import FastAPI
from pydantic import BaseModel
import uvicorn

app = FastAPI(title="Churn Prediction API", version="1.0.0")

MODEL = None
FEATURE_NAMES = ["계약개월수", "로그인빈도", "지원티켓", "결제지연", "활동추세", "최근로그인일"]


class CustomerFeatures(BaseModel):
    contract_months: int
    login_frequency: int
    support_tickets: int
    payment_delays: int
    activity_trend: float
    last_login_days: int


class PredictionResponse(BaseModel):
    churn_probability: float
    risk_level: str
    risk_score: float
    key_factors: list[str]


def load_model():
    global MODEL
    model_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "churn_model.joblib")
    if os.path.exists(model_path):
        MODEL = joblib.load(model_path)
        print(f"모델 로드 완료: {model_path}")
    else:
        print(f"모델 파일 없음, 학습을 먼저 실행하세요: {model_path}")
        # 자동 학습 시도
        from train_model import train
        MODEL = train()


def get_risk_level(prob: float) -> str:
    if prob >= 0.7:
        return "매우 높음"
    elif prob >= 0.4:
        return "높음"
    elif prob >= 0.2:
        return "중간"
    else:
        return "낮음"


def get_key_factors(features: CustomerFeatures) -> list[str]:
    """고객의 주요 이탈 위험 요인 식별"""
    factors = []
    if features.payment_delays >= 3:
        factors.append(f"결제 지연 {features.payment_delays}회 — 신용도 위험")
    if features.support_tickets >= 4:
        factors.append(f"지원 티켓 {features.support_tickets}건 — 불만 누적 가능")
    if features.login_frequency < 5:
        factors.append(f"월 로그인 {features.login_frequency}회 — 참여도 저조")
    if features.activity_trend < -30:
        factors.append(f"활동 추세 {features.activity_trend}% — 급격한 활동 감소")
    if features.last_login_days >= 14:
        factors.append(f"최근 {features.last_login_days}일 미접속 — 이탈 신호")
    if features.contract_months < 3:
        factors.append(f"계약 {features.contract_months}개월 — 초기 이탈 위험")
    if not factors:
        factors.append("특별한 위험 요인 없음 — 양호")
    return factors[:4]


@app.get("/health")
async def health():
    return {"status": "ok", "model_loaded": MODEL is not None}


@app.post("/predict", response_model=PredictionResponse)
async def predict(features: CustomerFeatures):
    if MODEL is None:
        return PredictionResponse(
            churn_probability=0.5,
            risk_level="중간",
            risk_score=0.5,
            key_factors=["모델 미로드"],
        )

    X = np.array([[
        features.contract_months,
        features.login_frequency,
        features.support_tickets,
        features.payment_delays,
        features.activity_trend,
        features.last_login_days,
    ]])

    prob = float(MODEL.predict_proba(X)[0, 1])
    risk_level = get_risk_level(prob)
    key_factors = get_key_factors(features)

    return PredictionResponse(
        churn_probability=round(prob, 4),
        risk_level=risk_level,
        risk_score=round(prob * 100, 1),
        key_factors=key_factors,
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=18756)
    args = parser.parse_args()

    load_model()
    print(f"이탈 예측 API 서버 시작 (포트 {args.port})...")
    uvicorn.run(app, host="127.0.0.1", port=args.port, log_level="warning")
