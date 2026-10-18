-- Зеркальный эскроу для offer-лотов (18.10.2026).
-- want-лот: автор = заказчик (buyer), откликнувшийся = исполнитель (seller).
-- offer-лот: автор = исполнитель (seller), откликнувшийся = заказчик (buyer);
-- при одобрении заявки замораживаются виты ОТКЛИКНУВШЕГОСЯ.
-- Схема kind уже ограничена в 0001 (CHECK kind IN ('offer','want')), меняем
-- только guard-триггер эскроу.

-- Триггер 0007 требовал a.applicant_id = NEW.seller_id — для offer-лота
-- исполнитель это автор, а откликнувшийся становится покупателем, и заказ
-- не проходил бы. Инвариант тот же: held-заказ создаётся только под
-- ОДОБРЕННУЮ заявку, но сторона заявки сверяется по kind лота —
-- для 'want' откликнувшийся это seller заказа, для 'offer' — buyer.
DROP TRIGGER market_orders_hold_requires_application;

CREATE TRIGGER market_orders_hold_requires_application BEFORE INSERT ON market_orders
WHEN NEW.status = 'held' AND NOT EXISTS (
  SELECT 1 FROM market_applications a
  JOIN market_lots l ON l.id = a.lot_id
  WHERE a.lot_id = NEW.lot_id AND a.status = 'approved'
    AND a.applicant_id = CASE WHEN l.kind = 'offer' THEN NEW.buyer_id ELSE NEW.seller_id END
)
BEGIN SELECT RAISE(ABORT, 'market hold requires approved application'); END;
