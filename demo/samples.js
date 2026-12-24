// The sample foods, by everyday names. Nutrition is for 100 g.
// [name, usual portion in g, calories, protein, carbs, fat, fiber, sugar, sodium in mg, picture in img/]
export const FOODS = [
  ['Blueberries', 140, 57, 0.7, 14.5, 0.3, 2.4, 10, 1],
  ['Almond Butter', 32, 614, 21, 18.8, 55.5, 10.3, 4.4, 7],
  ['Whole Grain Bread', 45, 247, 13, 41, 3.4, 7, 6, 400],
  ['Chicken Breast', 120, 120, 22.5, 0, 2.6, 0, 0, 45],
  ['Jasmine Rice, Cooked', 160, 130, 2.7, 28.2, 0.3, 0.4, 0.1, 1],
  ['Broccoli', 90, 34, 2.8, 6.6, 0.4, 2.6, 1.7, 33],
  ['Olive Oil', 14, 884, 0, 0, 100, 0, 0, 2],
  ['Granola Bar', 42, 452, 7.1, 69, 16.7, 4.8, 26.2, 333],
  ['Eggs', 50, 143, 12.6, 0.7, 9.5, 0, 0.4, 142],
  ['Hummus', 30, 237, 7.8, 15, 17.8, 5.5, 0.6, 426],
  ['Baby Carrots', 85, 35, 0.6, 8.2, 0.1, 2.9, 4.8, 78],
  ['Marinara Sauce', 125, 80, 1.6, 4.8, 5.6, 0.8, 3.2, 336],
  ['Protein Bar', 52, 404, 23, 46, 17.3, 9.6, 28.8, 250],
  ['Oat Milk', 240, 48, 0.8, 5.1, 2.8, 0.8, 1.9, 42],
  ['Salmon Burger', 113, 150, 17.7, 1.8, 8, 0, 0, 300],
  ['Banana', 118, 89, 1.1, 22.8, 0.3, 2.6, 12.2, 1, 'pantry_bananas'],
  ['Apple', 182, 57, 0.3, 13.7, 0.1, 2.3, 10.4, 1],
  ['Avocado', 50, 160, 2, 8.5, 14.7, 6.7, 0.7, 7, 'pantry_avocados'],
  ['Rolled Oats', 40, 379, 13.2, 67.7, 6.5, 10.1, 1, 6],
  ['Greek Yogurt', 170, 59, 10.2, 3.6, 0.4, 0, 3.2, 36],
  ['Sweet Potato', 150, 90, 2, 20.7, 0.2, 3.3, 6.5, 36],
  ['Spinach', 30, 23, 2.9, 3.6, 0.4, 2.2, 0.4, 79],
  ['Salmon', 150, 206, 22.1, 0, 12.4, 0, 0, 61],
  ['Coffee', 240, 1, 0.1, 0, 0, 0, 0, 2],
  ['Milk, 2%', 244, 50, 3.3, 4.8, 2, 0, 5.1, 47],
  ['Tomatoes', 123, 18, 0.9, 3.9, 0.2, 1.2, 2.6, 5],
  ['Cucumber', 100, 15, 0.7, 3.6, 0.1, 0.5, 1.7, 2],
  ['Feta', 28, 265, 14.2, 3.9, 21.5, 0, 0, 1139],
];

// Three days of eating, taken in turn: breakfast, lunch, dinner, snacks.
export const DAYS = [
  [[['Rolled Oats', 60], ['Blueberries', 70], ['Almond Butter', 16], ['Coffee', 240]], [['Chicken Breast', 150], ['Jasmine Rice, Cooked', 180], ['Broccoli', 90], ['Olive Oil', 10]], [['Salmon', 150], ['Sweet Potato', 180], ['Spinach', 40]], [['Greek Yogurt', 170], ['Banana', 118]]],
  [[['Eggs', 100], ['Whole Grain Bread', 45], ['Avocado', 50], ['Coffee', 240], ['Milk, 2%', 60]], [['Salmon Burger', 113], ['Whole Grain Bread', 90], ['Baby Carrots', 85], ['Hummus', 45]], [['Chicken Breast', 170], ['Marinara Sauce', 125], ['Broccoli', 100]], [['Protein Bar', 52], ['Apple', 182]]],
  [[['Greek Yogurt', 170], ['Blueberries', 100], ['Granola Bar', 42]], [['Chicken Breast', 140], ['Jasmine Rice, Cooked', 160], ['Spinach', 30], ['Avocado', 50]], [['Salmon', 170], ['Jasmine Rice, Cooked', 150], ['Broccoli', 90]], [['Almond Butter', 16], ['Apple', 182], ['Oat Milk', 240]]],
];

// [name, servings (a recipe) or 0 (a meal), picture in img/, [food, grams]]
export const MEALS = [
  ['Oats and Blueberries', 0, null, [['Rolled Oats', 60], ['Blueberries', 70], ['Almond Butter', 16]]],
  ['Chicken Rice Bowl', 0, null, [['Chicken Breast', 150], ['Jasmine Rice, Cooked', 180], ['Broccoli', 90], ['Olive Oil', 10]]],
  ['Chicken Tikka Masala', 4, 'chicken_tikka_masala', [['Chicken Breast', 700], ['Greek Yogurt', 170], ['Marinara Sauce', 500], ['Jasmine Rice, Cooked', 640], ['Olive Oil', 28]]],
  ['Greek Salad', 4, 'greek_salad', [['Tomatoes', 500], ['Cucumber', 300], ['Feta', 115], ['Olive Oil', 40]]],
  ['Shakshuka', 2, 'shakshuka', [['Eggs', 200], ['Tomatoes', 400], ['Marinara Sauce', 125], ['Feta', 56], ['Olive Oil', 14]]],
];
